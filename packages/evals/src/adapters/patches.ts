import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  entryView,
  buildEntry,
  checkCounts,
  modelView,
  patchMatchups,
  pendingPatches,
} from "../core/build-results.ts";
import type { BuildSnapshot, PairProblem, PatchTarget } from "../core/build-results.ts";
import type { spendingLimit } from "../core/budget.ts";
import type { Estimate } from "../core/effort-pricing.ts";
import { sha256 } from "../core/identity.ts";
import { trialKey } from "../core/matrix.ts";
import { summarizeSessionTree } from "../core/metrics.ts";
import type { Pricing } from "../core/metrics.ts";
import { modelName } from "../core/model-name.ts";
import { digest, link, pairKey } from "../core/pairs.ts";
import { id, InputError } from "../core/parse.ts";
import { parsePatch } from "../core/patch.ts";
import type { SourceTree } from "../core/patch-context.ts";
import {
  PacketRefused,
  parsePatchVote,
  patchMaterial,
  patchMethod,
  patchPacket,
  patchVerdict,
} from "../core/patch-pairs.ts";
import type { PatchBuild, PatchPair, SavedPatchVote } from "../core/patch-pairs.ts";
import type { Question } from "../core/question-schema.ts";
import type { Catalog } from "../core/questions.ts";
import type { providerLimits } from "../core/quota.ts";
import type { Quote } from "../core/reservations.ts";
import type { Case, GradePlan, Id, SessionTreeMetrics } from "../core/types.ts";
import type { judgeExecutor } from "./judge-executor.ts";
import { evidence, redact } from "./redaction.ts";
import { atomic, files, store } from "./store.ts";
import type { JobWriter } from "./store.ts";

/** Read the pinned commit's objects directly, so no checkout or filter can alter them. */
export function sourceTree(repo: string, commit: string): SourceTree {
  const git = (args: Array<string>, input?: string) =>
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd: repo,
      input,
      maxBuffer: 256 * 1_048_576,
      stdio: ["pipe", "pipe", "pipe"],
    });
  const objects = new Map(
    git(["ls-tree", "-r", "-z", "--full-tree", commit])
      .toString()
      .split("\0")
      .flatMap((row) => {
        const entry = /^100(?:644|755) blob ([a-f0-9]+)\t([\s\S]+)$/.exec(row);
        return entry ? [[entry[2], entry[1]] as const] : [];
      }),
  );
  return {
    paths: [...objects.keys()],
    read(paths) {
      const wanted = paths.flatMap((p) => objects.get(p) ?? []);
      const out = wanted.length
        ? git(["cat-file", "--batch"], wanted.join("\n") + "\n")
        : Buffer.of();
      const found = new Map<string, string>();
      let at = 0;
      for (const path of paths.filter((p) => objects.has(p))) {
        const end = out.indexOf(10, at);
        const size = Number(out.toString("latin1", at, end).split(" ")[2]);
        if (!Number.isSafeInteger(size)) {
          throw Error("Missing source object");
        }
        const body = out.subarray(end + 1, end + 1 + size);
        found.set(path, body.includes(0) ? "[binary file]" : body.toString("utf8"));
        at = end + 1 + size + 1;
      }
      return found;
    },
  };
}
function savedPatch(root: string, build: PatchBuild) {
  const body = readFileSync(store(root, build.run).path(build.patchPath));
  if (new Bun.CryptoHasher("sha256").update(body).digest("hex") !== build.patchSha256) {
    throw Error("Saved patch changed");
  }
  return body.toString("utf8");
}

/** Builds packets for one library, reading each pinned commit and pair once. */
export function patchReader(root: string) {
  const trees = new Map<string, SourceTree>();
  const materials = new Map<string, ReturnType<typeof patchMaterial> | PacketRefused>();
  function tree(task: Case) {
    const [{ repo, ref }] = task.workspace;
    const key = repo + "\0" + ref;
    let found = trees.get(key);
    if (!found) {
      try {
        found = sourceTree(resolve(root, "..", "repos", repo), ref);
      } catch {
        throw new PacketRefused("source_unavailable", "The starting commit can't be read");
      }
      trees.set(key, found);
    }
    return found;
  }
  function material(pair: PatchPair) {
    const sides = [pair.left, pair.right].toSorted((a, b) => link(a).localeCompare(link(b)));
    const key = digest([sides.map((b) => [link(b), b.patchSha256, b.models]), pair.left.task]);
    let found = materials.get(key);
    if (!found) {
      try {
        found = patchMaterial(pair, {
          tree: tree(pair.left.task),
          redact: evidence,
          read: (build) => {
            try {
              return savedPatch(root, build);
            } catch {
              throw new PacketRefused("unreadable_patch", "A saved patch is missing or changed");
            }
          },
        });
      } catch (error) {
        if (!(error instanceof PacketRefused)) {
          throw error;
        }
        found = error;
      }
      materials.set(key, found);
    }
    if (found instanceof PacketRefused) {
      throw found;
    }
    return found;
  }
  const packet = (pair: PatchPair, plan: GradePlan) =>
    patchPacket(pair.left.task, plan, material(pair));
  const problems = new Map<string, ReturnType<PairProblem>>();
  /** Why a pair can't be sent to any judge, or null. Neither label nor judge changes the answer. */
  const problem = (pair: PatchPair, plan: GradePlan) => {
    const key = plan.packetDigest;
    let found = problems.get(key);
    if (found === undefined) {
      try {
        packet(pair, plan);
        found = null;
      } catch (error) {
        if (!(error instanceof PacketRefused)) {
          throw error;
        }
        found = { reason: error.reason, detail: error.message };
      }
      problems.set(key, found);
    }
    return found;
  };
  return { packet, problem };
}
export type PatchReader = ReturnType<typeof patchReader>;

const directory = (root: string, run: Id) => join(root, "runs", run, "patch-votes");
const packetFile = (root: string, run: Id, sha: string) =>
  join(root, "runs", run, "patch-packets", sha + ".txt");
/** Votes on patches, each checked against its file name, its inputs and the exact packet sent. */
export function patchVotes(
  root: string,
  run: Id,
  cases: ReadonlyArray<Case>,
): Array<SavedPatchVote> {
  const packets = new Map<string, boolean>();
  const intact = (sha: string) => {
    let ok = packets.get(sha);
    if (ok === undefined) {
      const path = packetFile(root, run, sha);
      ok = existsSync(path) && sha256(readFileSync(path, "utf8")) === sha;
      packets.set(sha, ok);
    }
    return ok;
  };
  return files(directory(root, run), ".json").map((file) => {
    try {
      const data = readFileSync(join(directory(root, run), file), "utf8");
      const vote = parsePatchVote(JSON.parse(data), cases);
      if (file === `${pairKey(vote)}-${sha256(data)}.json` && intact(vote.promptSha256)) {
        return vote;
      }
    } catch {
      // Report it as unreadable. It must not hide the other votes.
    }
    return { status: "corrupt" as const, key: file.split("-")[0] };
  });
}
export function buildSnapshots<T extends BuildSnapshot>(
  root: string,
  runs: ReadonlyArray<T>,
): Array<T & Pick<BuildSnapshot, "builds" | "patchVotes">> {
  return runs.map((run) =>
    run.spec.cases.some((c) => c.build)
      ? {
          ...run,
          builds: store(root, run.runId).builds(),
          patchVotes: patchVotes(root, run.runId, run.spec.cases),
        }
      : run,
  );
}

type Packet = ReturnType<typeof patchPacket>;
export type PatchRequest = {
  plan: GradePlan;
  c: Case;
  estimate: Quote | null;
  patches: Packet & {
    method: string;
    pair: PatchTarget["pair"];
    attempts: PatchTarget["attempts"];
  };
};
type Ending =
  | { status: "completed"; result: ReturnType<typeof patchVerdict> }
  | { status: "invalid"; rawResponse: string; validationError: string }
  | { status: "failed" | "timed_out" | "interrupted" }
  | {
      status: "quota_exhausted";
      provider: string;
      model: string;
      message: string;
      resetsAt?: number;
    };
export function savePatchVote(
  root: string,
  { plan, c, patches }: PatchRequest,
  ending: Ending & { wallMs: number; metrics: SessionTreeMetrics; sessionId?: string },
) {
  const { pair, prompt, leaks, method } = patches;
  const run = pair.left.run;
  const sha = (label: string) =>
    link(pair.left) === plan.unblind[label] ? pair.left.patchSha256 : pair.right.patchSha256;
  const promptSha256 = sha256(prompt);
  const data = JSON.stringify(
    {
      ...plan,
      ...ending,
      method,
      patches: { A: sha("A"), B: sha("B") },
      promptSha256,
      leaks,
      createdAt: Date.now(),
      voteId: crypto.randomUUID(),
    },
    null,
    2,
  );
  parsePatchVote(JSON.parse(data), [c]);
  const path = packetFile(root, run, promptSha256);
  if (!existsSync(path)) {
    atomic(path, prompt);
  }
  atomic(join(directory(root, run), `${pairKey(plan)}-${sha256(data)}.json`), data);
}

const replyRoom = 24_000;
// Packets are far larger than reviews, so review prices can't stand in for them.
const charactersPerToken = 3;
const replyTokens = { minimal: 4000, low: 6000, medium: 12_000, high: 24_000 };
export function patchQuote(
  model: string,
  characters: number,
  pricing: Pricing,
  observed: ReadonlyArray<{ usd: number; characters: number }>,
  bootstrapUsd?: number,
): Quote | null {
  const effort = model.split("#")[1] ?? "medium";
  const output = Object.entries(replyTokens).find(([k]) => k === effort)?.[1] ?? 48_000;
  const priced = summarizeSessionTree(
    [
      {
        model,
        session: "quote",
        toolCalls: 0,
        errors: 0,
        tokens: {
          input: Math.ceil(characters / charactersPerToken),
          output,
          reasoning: 0,
          cacheRead: 0,
          cacheWrite: 0,
        },
      },
    ],
    pricing,
  );
  const seen = Math.max(0, ...observed.map((o) => (o.usd * characters) / o.characters));
  const known = priced.partial ? 0 : priced.estimatedCost;
  const usd = Math.max(known, seen);
  const point: Estimate | null =
    usd > 0
      ? { usd, source: seen > known ? "observed" : "unobserved", basis: "patch-packet" }
      : bootstrapUsd
        ? { usd: bootstrapUsd, source: "unobserved", basis: "bootstrap" }
        : null;
  // Doubling covers a cache write premium and a longer answer.
  return point && { ...point, factor: 2, reservedUsd: point.usd * 2 };
}

/** What one draw still needs, with everything that will not be sent and why. */
export function patchRequests(
  root: string,
  q: Question,
  catalog: Catalog,
  runs: ReadonlyArray<BuildSnapshot>,
  options: {
    draw: number;
    reader: PatchReader;
    pricing: Pricing;
    bootstrapUsd?: number;
    /** Keys the owner named, the only way to repeat a request that failed. */
    only?: ReadonlySet<string>;
  },
) {
  const found = patchMatchups(q, runs, catalog);
  const unsupported = found.problem ?? (found.groups.length ? null : "Expected preference rules.");
  if (unsupported) {
    throw new InputError(unsupported);
  }
  if (found.corrupt) {
    throw new InputError("Unreadable patch votes; inspect before comparing");
  }
  const observed = Map.groupBy(
    found.votes.flatMap((v) => {
      const usd = v.metrics.estimatedCost + v.metrics.reportedCost;
      const path = packetFile(root, id(v.unblind.A.split("/")[0]), v.promptSha256);
      const other = packetFile(root, id(v.unblind.B.split("/")[0]), v.promptSha256);
      const file = [path, other].find((p) => existsSync(p));
      return v.status === "completed" && !v.metrics.partial && usd > 0 && file
        ? [{ model: v.judge.model, usd, characters: Bun.file(file).size }]
        : [];
    }),
    (v) => v.model,
  );
  const requests: Array<PatchRequest> = [];
  const refused: Array<{ builds: Array<string>; reason: string; detail: string }> = [];
  const failed: Array<{ key: string; model: string; status: string }> = [];
  const refusedPairs = new Set<PatchTarget["pair"]>();
  for (const { pair, judge, plan, attempts } of pendingPatches(found, options.draw)) {
    const key = pairKey(plan);
    if (options.only && !options.only.has(key)) {
      continue;
    }
    if (refusedPairs.has(pair)) {
      continue;
    }
    const problem = options.reader.problem(pair, plan);
    if (problem) {
      refusedPairs.add(pair);
      refused.push({ builds: [link(pair.left), link(pair.right)], ...problem });
      continue;
    }
    if (attempts.length && !options.only) {
      failed.push({ key, model: judge.model, status: attempts[attempts.length - 1].status });
      continue;
    }
    const packet = options.reader.packet(pair, plan);
    const context = options.pricing[judge.model.split("#")[0]]?.context;
    const tokens = Math.ceil(packet.prompt.length / 3.5) + replyRoom;
    if (context !== undefined && tokens > context) {
      refused.push({
        builds: [link(pair.left), link(pair.right)],
        reason: "judge_context_too_small",
        detail: `${modelName(judge.model)} reads ${context} tokens; this needs about ${tokens}`,
      });
      continue;
    }
    requests.push({
      plan,
      c: pair.left.task,
      estimate: patchQuote(
        judge.model,
        packet.prompt.length,
        options.pricing,
        observed.get(judge.model) ?? [],
        options.bootstrapUsd,
      ),
      patches: { ...packet, method: patchMethod, pair, attempts },
    });
  }
  return {
    requests,
    refused,
    failed,
    ineligible: found.entries
      .filter((e) => e.outcome !== "passed" || e.older)
      .map((e) => ({
        build: link(e),
        model: e.answered ?? e.model,
        outcome: e.outcome,
        reasons: [...e.reasons, ...(e.older ? ["older_version"] : [])],
      })),
    unknownModel: found.entries.filter((e) => e.flags.length).map(link),
  };
}

/** False when builds, checks, votes or attempts changed since the request was planned. */
export function stillNeeded(
  q: Question,
  catalog: Catalog,
  runs: ReadonlyArray<BuildSnapshot>,
  { plan, patches }: PatchRequest,
) {
  const target = pendingPatches(patchMatchups(q, runs, catalog), plan.draw).find(
    (t) => pairKey(t.plan) === pairKey(plan),
  );
  return !!target && digest(target.attempts) === digest(patches.attempts);
}

function readReply(output: string, quotes: Packet["quotes"]) {
  const body = output
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");
  return patchVerdict(
    JSON.parse(body, (_, value: unknown) => (typeof value === "string" ? evidence(value) : value)),
    quotes,
  );
}
/** One request, one attempt. Whatever happens is recorded; nothing is retried here. */
export async function judgePatches(
  executor: Pick<ReturnType<typeof judgeExecutor>, "run" | "cancelled">,
  root: string,
  planned: PatchRequest & { reservedUsd: number | null },
  timeout: number,
  limits: ReturnType<typeof providerLimits>,
  limit: ReturnType<typeof spendingLimit>,
  job?: Pick<JobWriter, "start">,
) {
  if (limits.stops.size) {
    return;
  }
  const { plan, c, patches } = planned;
  const { judge } = plan;
  const finish = job?.start({ case: c.id, model: judge.model, judge: judge.id });
  const started = Date.now();
  let reply: Awaited<ReturnType<typeof executor.run>>;
  try {
    reply = await executor.run({
      judge,
      prompt: patches.prompt,
      seconds: timeout,
      observe: finish?.observe,
    });
  } catch {
    reply = {
      status: executor.cancelled ? "interrupted" : "failed",
      wallMs: Date.now() - started,
      metrics: summarizeSessionTree([], {}),
      // The session never opened, or its answer was lost with the server.
      sessionId: "",
      answered: undefined,
    };
  }
  const request = { ...planned, plan: { ...plan, answered: reply.answered } };
  const { wallMs, metrics } = reply;
  const common = { wallMs, metrics, sessionId: reply.sessionId || undefined };
  if (reply.status === "quota_exhausted") {
    const { status, provider, model, resetsAt } = reply;
    savePatchVote(root, request, {
      ...common,
      status,
      provider,
      model,
      resetsAt,
      message: redact(reply.message),
    });
    finish?.("quota_stopped", metrics);
    limit.record(metrics);
    return;
  }
  if (reply.status !== "completed") {
    savePatchVote(root, request, { ...common, status: reply.status });
    finish?.("failed", metrics);
    if (common.sessionId) {
      limit.recordFailure(metrics, request.reservedUsd);
    }
    return executor.cancelled ? undefined : false;
  }
  let result: ReturnType<typeof patchVerdict>;
  try {
    if (metrics.toolCalls) {
      throw Error("Judge used tools");
    }
    result = readReply(reply.output, patches.quotes);
  } catch (error) {
    savePatchVote(root, request, {
      ...common,
      status: "invalid",
      rawResponse: redact(reply.output),
      validationError: redact(Error.isError(error) ? error.message : String(error)),
    });
    finish?.("failed", metrics, common.sessionId);
    limit.recordFailure(metrics, request.reservedUsd);
    return false;
  }
  savePatchVote(root, request, { ...common, status: "completed", result });
  finish?.("completed", metrics);
  limit.record(metrics);
  return true;
}

/** Everything about one build for its own page. */
export function buildDetail(
  root: string,
  run: BuildSnapshot,
  key: string,
  cases: ReadonlyArray<Case>,
) {
  const trial = run.trials.find((t) => trialKey(t) === key);
  const [snapshot] = buildSnapshots(root, [run]);
  const entry = trial && buildEntry(snapshot, trial, cases);
  if (!entry) {
    return null;
  }
  const checks = entry.saved?.checks ?? null;
  const patch = entry.saved?.build.patch ?? null;
  let changed: Array<object> | null = null;
  let unavailable: string | null = patch ? null : "no_build_record";
  if (patch?.status === "saved") {
    try {
      changed = parsePatch(evidence(savedPatch(root, entry))).map(
        ({ path, status, added, removed, binary, text }) => ({
          path,
          status,
          added,
          removed,
          binary,
          text: binary ? "" : text,
        }),
      );
    } catch {
      unavailable = "unreadable";
    }
  } else if (patch) {
    unavailable = patch.status === "unavailable" ? patch.reason : patch.status;
  }
  const { checks: _, ...view } = entryView(entry);
  return {
    ...view,
    eval: run.spec.eval,
    request: entry.task.prompt,
    model: modelView(entry),
    network: entry.saved?.build.network ?? [],
    checkCounts: checkCounts(checks),
    checks:
      checks?.checks.map(
        ({ id, behavior, essential, status, reason, tests, failures, output, wallMs }) => ({
          id,
          behavior,
          essential,
          status,
          reason,
          tests,
          failures,
          output,
          wallMs,
        }),
      ) ?? [],
    checkedAt: checks?.createdAt ?? null,
    files: changed,
    patchUnavailable: unavailable,
  };
}
