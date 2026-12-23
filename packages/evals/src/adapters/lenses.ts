import { existsSync, readFileSync } from "node:fs";
import { guidance, withResources } from "./resources.ts";
import type { Resources } from "./resources.ts";
import { join } from "node:path";
import {
  buildEntry,
  checkCounts,
  entryView,
  lensReviews,
  namedJudge,
  modelView,
  pendingSessions,
  reviewsOf,
  roundProblem,
  startOf,
  whyNoScore,
} from "../core/build-results.ts";
import type { BuildEntry, BuildSnapshot, LensTarget } from "../core/build-results.ts";
import type { spendingLimit } from "../core/budget.ts";
import type { Estimate } from "../core/effort-pricing.ts";
import { needsLook } from "../core/builds.ts";
import { sha256 } from "../core/identity.ts";
import { reproductionFault } from "../core/lens-proof.ts";
import { quoted } from "../core/lens-reply.ts";
import type { Asked } from "../core/lens-reply.ts";
import {
  checkedReply,
  citedPaths,
  counts,
  currentLenses,
  failureText,
  judgeSeats,
  lensKey,
  lensMethod,
  lensPrompt,
  parseLensSession,
  parseProofs,
  supportedProofs,
} from "../core/lens-sessions.ts";
import type {
  CompletedSession,
  LensPlan,
  LensSession,
  Proof,
  ProofRecord,
  SavedSession,
} from "../core/lens-sessions.ts";
import { trialKey } from "../core/matrix.ts";
import { summarizeSessionTree } from "../core/metrics.ts";
import type { Pricing } from "../core/metrics.ts";
import { digest, link } from "../core/pairs.ts";
import { id, InputError, object } from "../core/parse.ts";
import { builderNames, maskIdentity, parsePatch } from "../core/patch.ts";
import type { Leak } from "../core/patch.ts";
import type { Question } from "../core/question-schema.ts";
import type { Catalog } from "../core/questions.ts";
import type { providerLimits } from "../core/quota.ts";
import type { Quote } from "../core/reservations.ts";
import type { Case, Id, Judge, SessionTreeMetrics } from "../core/types.ts";
import { judgeKey } from "../core/votes.ts";
import { openAttempt } from "./attempts.ts";
import type { BuildCase, BuildRunner } from "./builds.ts";
import type { Launch } from "./opencode.ts";
import { evidence, redact } from "./redaction.ts";
import { atomic, files, listRuns, store } from "./store.ts";
import type { JobWriter, Store } from "./store.ts";

const folder = (root: string, run: Id, kind: "lens-sessions" | "lens-proofs") =>
  join(root, "runs", run, kind);
/** Judge sessions kept by one run, each checked against its file name and joined with its proofs. */
export function lensSessions(root: string, run: Id): Array<SavedSession> {
  let owners: Map<string, Id> | undefined;
  const proofs = files(folder(root, run, "lens-proofs"), ".json")
    .flatMap((file) => {
      try {
        const path = join(folder(root, run, "lens-proofs"), file);
        return [parseProofs(JSON.parse(readFileSync(path, "utf8")))];
      } catch {
        // Without its proof a problem shows as not rerun, which is safe.
        return [];
      }
    })
    .sort((a, b) => a.createdAt - b.createdAt);
  return files(folder(root, run, "lens-sessions"), ".json").map((file) => {
    try {
      const data = readFileSync(join(folder(root, run, "lens-sessions"), file), "utf8");
      const session = parseLensSession(JSON.parse(data));
      if (file === `${lensKey(session)}-${sha256(data)}.json`) {
        if (session.question === undefined) {
          const path = join(root, "questions", "legacy-lens-owners.json");
          owners ??= new Map(
            existsSync(path)
              ? Object.entries(object(JSON.parse(readFileSync(path, "utf8")))).map(
                  ([key, value]) => [key, id(value)],
                )
              : [],
          );
          const question = owners.get(session.session);
          if (question) {
            Object.assign(session, { legacyKey: lensKey(session), question });
          }
        }
        const own = proofs.filter((p) => p.session === session.session).map((p) => p.proofs);
        const saved: ProofRecord["proofs"] = Object.assign({}, ...own);
        return session.status === "completed"
          ? { ...session, proofs: supportedProofs(session, saved) }
          : session;
      }
    } catch {
      // Report it as unreadable. It must not hide the other sessions.
    }
    return { status: "corrupt" as const };
  });
}
export function buildSnapshots<T extends BuildSnapshot>(
  root: string,
  runs: ReadonlyArray<T>,
): Array<T & Pick<BuildSnapshot, "builds" | "lensSessions">> {
  return runs.map((run) =>
    run.spec.cases.some((c) => c.build)
      ? {
          ...run,
          builds: store(root, run.runId).builds(),
          lensSessions: lensSessions(root, run.runId),
        }
      : run,
  );
}

/** The exact saved patch of a build, or an error if it is missing or changed. */
function savedPatch(root: string, build: string, sha: string) {
  const [run, key] = build.split("/");
  const storage = store(root, id(run));
  const patch = storage.builds().find((b) => b.build.trialKey === key)?.build.patch;
  const body = patch?.status === "saved" ? readFileSync(storage.path(patch.path)) : null;
  if (!body || new Bun.CryptoHasher("sha256").update(body).digest("hex") !== sha) {
    throw new InputError("A saved patch is missing or changed");
  }
  return body;
}
/** What the judge gets to run: the patch without the lines that say who wrote it. */
function shownPatch(root: string, build: BuildEntry) {
  const body = savedPatch(root, link(build), build.patchSha256);
  const text = body.toString("utf8");
  // Odd bytes wouldn't survive an edit, so such a patch is shown as it is.
  const whole = Buffer.from(text).equals(body);
  const masked = maskIdentity(text, builderNames(build.models), !!build.builder);
  if (masked.hold || (build.builder && !whole && masked.leaks.some((l) => l.action === "masked"))) {
    throw Error("Role attribution cannot safely be removed. Review the patch before judging.");
  }
  return {
    patch:
      whole && masked.leaks.some((l) => l.action === "masked") ? Buffer.from(masked.text) : body,
    leaks: whole ? masked.leaks : masked.leaks.map((l): Leak => ({ ...l, action: "mention" })),
    changed: parsePatch(text).map((f) => f.path),
    bytes: body.length,
  };
}

export type SessionRequest = {
  plan: LensPlan;
  c: Case;
  estimate: Quote | null;
  lens: {
    key: string;
    prompt: string;
    asked: Asked;
    leaks: Record<string, Array<Leak>>;
    patchBytes: number;
    /** The exact changes the judge gets, in base64. */
    shown: Record<string, string>;
    attempts: LensTarget["attempts"];
  };
};

const outputFactor = { minimal: 0.4, low: 0.6, medium: 1, high: 2 };
/**
 * A rough price for one session. The judge reads each change once and about as much source
 * around it, then works in turns that each resend what it has read so far.
 */
export function sessionQuote(
  model: string,
  builds: number,
  patchBytes: number,
  pricing: Pricing,
  observed: ReadonlyArray<{ usd: number; builds: number }> = [],
  bootstrapUsd?: number,
): Quote | null {
  const effort = model.split("#")[1] ?? "medium";
  const factor = Object.entries(outputFactor).find(([k]) => k === effort)?.[1] ?? 3;
  const turns = 15 + 10 * builds;
  const read = 30_000 + (2 * patchBytes) / 3.5;
  const output = factor * (turns * 500 + builds * 4000);
  const writes = pricing[model.split("#")[0]]?.cacheWrite !== undefined;
  const priced = summarizeSessionTree(
    Array.from({ length: turns }, (_, i) => {
      const fresh = Math.ceil((read + output) / turns);
      return {
        model,
        session: "quote",
        toolCalls: 0,
        errors: 0,
        tokens: {
          input: writes ? 0 : fresh,
          cacheWrite: writes ? fresh : 0,
          cacheRead: 20_000 + fresh * i,
          output: Math.ceil(output / turns),
          reasoning: 0,
        },
      };
    }),
    pricing,
  );
  const seen = Math.max(0, ...observed.map((o) => (o.usd * builds) / o.builds));
  const known = priced.partial ? 0 : priced.estimatedCost;
  const usd = Math.max(known, seen);
  const point: Estimate | null =
    usd > 0
      ? { usd, source: seen > known ? "observed" : "unobserved", basis: "lens-session" }
      : bootstrapUsd
        ? { usd: bootstrapUsd, source: "unobserved", basis: "bootstrap" }
        : null;
  // Doubling covers a judge that digs deeper than most. Only the time limit ends a session.
  return point && { ...point, factor: 2, reservedUsd: point.usd * 2 };
}

/** The sessions still needed, with everything that won't be sent and why. */
export function sessionRequests(
  root: string,
  q: Question,
  catalog: Catalog,
  runs: ReadonlyArray<BuildSnapshot>,
  options: {
    pricing: Pricing;
    bootstrapUsd?: number;
    /** Keys the owner named, the only way to repeat a session that failed. */
    only?: ReadonlySet<string>;
  },
) {
  const found = lensReviews(q, runs, catalog);
  if (found.problem) {
    throw new InputError(found.problem);
  }
  if (found.corrupt) {
    throw new InputError("Unreadable judge sessions; inspect before reviewing");
  }
  const observed = Map.groupBy(
    found.sessions.flatMap((s) => {
      const usd = s.metrics.estimatedCost + s.metrics.reportedCost;
      return counts(s) && !s.metrics.partial && usd > 0
        ? [{ model: s.judge.model, usd, builds: Object.keys(s.unblind).length }]
        : [];
    }),
    (s) => s.model,
  );
  const requests: Array<SessionRequest> = [];
  const refused: Array<{ builds: Array<string>; reason: string; detail: string }> = [];
  const failed: Array<{ key: string; model: string; status: string; costUsd: number | null }> = [];
  for (const { round, judge, plan, asked, attempts } of pendingSessions(found)) {
    const key = lensKey(plan);
    if (options.only && !options.only.has(key)) {
      continue;
    }
    const problem = roundProblem(round);
    if (problem) {
      refused.push({ builds: round.builds.map(link), ...problem });
      continue;
    }
    if (attempts.length && !options.only) {
      const spent = attempts.map((a) => a.costUsd);
      failed.push({
        key,
        model: judge.model,
        status: attempts[attempts.length - 1].status,
        // One unknown price makes the total unknown.
        costUsd: spent.some((usd) => usd === null)
          ? null
          : spent.reduce<number>((n, usd) => n + (usd ?? 0), 0),
      });
      continue;
    }
    const shown = new Map<string, ReturnType<typeof shownPatch>>();
    try {
      for (const [label, build] of Object.entries(plan.unblind)) {
        const entry = round.builds.find((b) => link(b) === build);
        if (entry) {
          shown.set(label, shownPatch(root, entry));
        }
      }
    } catch (error) {
      const detail = Error.isError(error) ? error.message : String(error);
      refused.push({ builds: round.builds.map(link), reason: "unreadable_patch", detail });
      continue;
    }
    const labels = Object.keys(plan.unblind);
    const patchBytes = [...shown.values()].reduce((n, p) => n + p.bytes, 0);
    requests.push({
      plan,
      c: round.task,
      estimate: sessionQuote(
        judge.model,
        labels.length,
        patchBytes,
        options.pricing,
        observed.get(judge.model),
        options.bootstrapUsd,
      ),
      lens: {
        key,
        prompt: lensPrompt(round.task, labels, asked, evidence),
        asked: {
          labels,
          lenses: asked.map((l) => ({ id: l.id, needsProblem: !!l.needsProblem })),
          changed: Object.fromEntries([...shown].map(([label, p]) => [label, p.changed])),
        },
        leaks: Object.fromEntries([...shown].map(([label, p]) => [label, p.leaks])),
        patchBytes,
        shown: Object.fromEntries(
          [...shown].map(([label, p]) => [label, p.patch.toString("base64")]),
        ),
        attempts,
      },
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
/** False when builds, checks or sessions changed since this one was planned. */
export function stillNeeded(
  q: Question,
  catalog: Catalog,
  runs: ReadonlyArray<BuildSnapshot>,
  { lens }: SessionRequest,
) {
  const target = pendingSessions(lensReviews(q, runs, catalog)).find(
    (t) => lensKey(t.plan) === lens.key,
  );
  return !!target && digest(target.attempts) === digest(lens.attempts);
}

type Ending =
  | {
      status: "completed";
      asked: Asked;
      reply: unknown;
      missingQuotes: Array<string>;
      reproductions: Record<string, Array<{ path: string; text: string }> | null>;
    }
  | { status: "invalid"; rawResponse: string; validationError: string }
  | { status: "failed" | "timed_out" | "interrupted"; reason?: string; rawResponse?: string }
  | {
      status: "quota_exhausted";
      rawResponse?: string;
      provider: string;
      model: string;
      message: string;
      resetsAt?: number;
    };
/** One run keeps the whole session, even when it also covers builds from other runs. */
export const keeper = ({ unblind }: Pick<LensPlan, "unblind">) =>
  id(Object.values(unblind).sort()[0].split("/")[0]);
type Ended = Ending & {
  wallMs: number;
  metrics: SessionTreeMetrics;
  /** The runner was killed, so nobody knows what the session cost. */
  killed?: true;
  sessionId?: string;
  answered?: unknown;
  network?: Array<string>;
  transcriptPath?: string;
};
export type SessionRecord = { key: string; data: string };
export const killedSession = (): Ended => ({
  status: "interrupted",
  killed: true,
  wallMs: 0,
  metrics: {
    ...summarizeSessionTree([], {}),
    partialReasons: ["The runner was killed"],
  },
});
export function sessionRecord({ plan, c, lens }: SessionRequest, ending: Ended): SessionRecord {
  const data = JSON.stringify(
    {
      ...plan,
      ...ending,
      method: lensMethod,
      caseId: c.id,
      leaks: lens.leaks,
      promptSha256: sha256(lens.prompt),
      createdAt: Date.now(),
      session: crypto.randomUUID(),
    },
    null,
    2,
  );
  return { key: lens.key, data };
}
/** Keeps a killed attempt out when the same session was saved after it began. */
export function saveSessionRecord(root: string, run: Id, { key, data }: SessionRecord) {
  const session = parseLensSession(JSON.parse(data));
  const dir = folder(root, run, "lens-sessions");
  const saved =
    session.status === "interrupted" &&
    session.killed &&
    files(dir, ".json")
      .filter((file) => file.startsWith(key))
      .some((file) => {
        const other = object(JSON.parse(readFileSync(join(dir, file), "utf8")));
        return Number(other.createdAt) >= session.createdAt;
      });
  if (!saved) {
    atomic(join(dir, `${key}-${sha256(data)}.json`), data);
  }
  return session;
}
export const saveSession = (root: string, request: SessionRequest, ending: Ended) =>
  saveSessionRecord(root, keeper(request.plan), sessionRecord(request, ending));

let checker: Promise<string> | undefined;
/** The validator as one file, so a judge can check its reply by the runner's own rules. */
async function replyChecker() {
  const { outputs } = await Bun.build({
    entrypoints: [join(import.meta.dir, "reply-check.ts")],
    target: "bun",
  });
  return outputs[0].text();
}

/** One session, one attempt. Whatever happens is recorded; nothing is retried here. */
export async function judgeBuilds(
  runner: Pick<BuildRunner, "review" | "reproduce">,
  root: string,
  request: SessionRequest & { reservedUsd: number | null },
  launch: Launch,
  seconds: number,
  limits: ReturnType<typeof providerLimits>,
  limit: ReturnType<typeof spendingLimit>,
  signals: {
    rate: (model: string) => void;
    cancelled: () => boolean;
    warn: (text: string) => void;
  },
  job?: Pick<JobWriter, "start">,
  resources?: Resources,
) {
  if (limits.stops.size) {
    return;
  }
  const { plan, c } = request;
  const { judge } = plan;
  if (!isBuildCase(c)) {
    throw Error("Expected a build case");
  }
  const task = withResources(c, resources);
  const lens = {
    ...request.lens,
    prompt: `${request.lens.prompt}\n\n${guidance({ ...task.build.limits, timeoutSeconds: seconds })}`,
  };
  request = { ...request, lens };
  const definition = join(root, "definitions", store(root, keeper(plan)).spec().eval);
  const finish = job?.start({ case: c.id, model: judge.model, judge: judge.id, lensKey: lens.key });
  const started = Date.now();
  const settled = openAttempt(root, keeper(plan), {
    session: sessionRecord(request, killedSession()),
  });
  let review: Awaited<ReturnType<BuildRunner["review"]>>,
    began = false;
  try {
    checker ??= replyChecker();
    review = await runner.review(
      definition,
      task,
      judge,
      launch,
      {
        prompt: lens.prompt,
        seconds,
        checkouts: Object.entries(lens.shown).map(([label, body]) => ({
          label,
          patch: Buffer.from(body, "base64"),
        })),
        files: { "asked.json": JSON.stringify(lens.asked), "check-reply.js": await checker },
        problems: lens.asked.labels.flatMap((label) =>
          Array.from({ length: 9 }, (_, i) => `${label}${i + 1}`),
        ),
      },
      () => (began = true),
      limits.block,
      signals.rate,
      finish?.observe,
    );
  } catch (error) {
    signals.warn(
      `Judge session stopped: ${Error.isError(error) ? error.message : String(error)}\n`,
    );
    const metrics = summarizeSessionTree([], {});
    const status = signals.cancelled() ? ("interrupted" as const) : ("failed" as const);
    const reply = Error.isError(error) && "reply" in error ? error.reply : null;
    saveSession(root, request, {
      status,
      rawResponse: typeof reply === "string" ? redact(reply) : undefined,
      wallMs: Date.now() - started,
      metrics,
    });
    settled();
    finish?.("failed", metrics);
    if (began) {
      limit.stopUncertain(metrics, request.reservedUsd);
    }
    return signals.cancelled() ? undefined : false;
  }
  const { result, answered, network } = review;
  const metrics = result.metrics;
  let ending: Ending;
  try {
    ending = await readEnding(review, lens.asked, signals.cancelled());
  } finally {
    await review.dispose();
  }
  const storage = store(root, keeper(plan));
  const session = saveSession(root, request, {
    ...ending,
    wallMs: result.wallMs,
    metrics,
    sessionId: result.sessionId || undefined,
    answered,
    network,
    transcriptPath: review.sessions
      ? storage.buildArtifact(`lens-${lens.key}`, started, "sessions.json", review.sessions)
      : undefined,
  });
  settled();
  if (session.status === "completed") {
    finish?.("completed", metrics);
    limit.record(metrics);
    if (!counts(session)) {
      signals.warn(`Judge session not counted. ${failureText(session)}\n`);
      return false;
    }
    await proveSession(runner, root, session, signals.warn, resources);
    return true;
  }
  if (session.status === "quota_exhausted") {
    finish?.("quota_stopped", metrics);
    limit.recordFailure(metrics, request.reservedUsd);
    return;
  }
  if (session.rawResponse) {
    signals.warn(`Judge session not counted. ${failureText(session)}. Its reply was kept.\n`);
  }
  finish?.("failed", metrics, session.sessionId);
  if (metrics.partial) {
    limit.stopUncertain(metrics, request.reservedUsd);
  }
  limit.record(metrics);
  return signals.cancelled() ? undefined : false;
}
/** Someone looked at the lines that name the checks and found them harmless. */
export function acceptMentions(storage: Store, key: string) {
  const checks = storage.builds().find((b) => b.build.trialKey === key)?.checks;
  if (!checks || !needsLook(checks)) {
    throw new InputError(`Nothing to accept for ${key}`);
  }
  storage.saveBuildChecks({
    ...checks,
    createdAt: Math.max(Date.now(), checks.createdAt + 1),
    accepted: true,
  });
  return checks.mentions;
}
const isBuildCase = (c: Case): c is BuildCase => c.build !== undefined;

async function readEnding(
  { result, reply, reproductions, read }: Awaited<ReturnType<BuildRunner["review"]>>,
  asked: Asked,
  cancelled: boolean,
): Promise<Ending> {
  // The session decides whether a reply counts, but what the judge wrote is always kept.
  const rawResponse = reply === null ? undefined : redact(reply);
  if (result.status === "quota_exhausted") {
    const { status, provider, model, resetsAt } = result;
    return { status, provider, model, resetsAt, message: redact(result.message), rawResponse };
  }
  if (result.status !== "completed") {
    return cancelled || result.status === "timed_out"
      ? { status: cancelled ? "interrupted" : result.status, rawResponse }
      : { status: result.status, reason: result.reason, rawResponse };
  }
  const invalid = (error: unknown): Ending => ({
    status: "invalid",
    rawResponse: rawResponse ?? "",
    validationError: redact(Error.isError(error) ? error.message : String(error)),
  });
  if (reply === null) {
    return invalid("The judge didn't write a reply");
  }
  let raw: unknown, cites: ReturnType<typeof citedPaths>;
  try {
    raw = JSON.parse(reply, (_, v: unknown) => (typeof v === "string" ? evidence(v) : v));
    cites = citedPaths(raw, asked);
  } catch (error) {
    return invalid(error);
  }
  let shown: Map<string, string>;
  try {
    shown = await read([...new Set(cites.map((c) => `${c.in}/${c.path}`))]);
  } catch {
    // A fault on this side. The reply can't be checked, so it can't count.
    return invalid("The quotes couldn't be checked");
  }
  try {
    const checked = checkedReply(raw, asked, (c) =>
      quoted(shown.get(`${c.in}/${c.path}`), c.quote),
    );
    const problems = new Set(checked.reply.builds.flatMap((b) => b.problems.map((p) => p.id)));
    return {
      status: "completed",
      asked,
      reply: raw,
      missingQuotes: checked.missing,
      reproductions: Object.fromEntries(
        Object.entries(reproductions).filter(([problem]) => problems.has(problem)),
      ),
    };
  } catch (error) {
    return invalid(error);
  }
}

/** The build as it started, even if its case has changed since. */
function original(root: string, session: CompletedSession, label: string) {
  const [run, key] = session.unblind[label].split("/");
  const storage = store(root, id(run));
  const inputs = storage.builds().find((b) => b.build.trialKey === key)?.build.inputs;
  const c = storage.spec().cases.find((v) => v.id === session.caseId);
  if (
    !c ||
    !isBuildCase(c) ||
    startOf(inputs) !== session.start ||
    c.workspace[0].ref !== inputs?.commit ||
    c.build.image !== inputs.image ||
    (c.build.dependencies?.sha256 ?? null) !== inputs.dependenciesSha256
  ) {
    throw new InputError("The saved build started from something else than the judge saw");
  }
  return c;
}
/** Rerun a session's reproductions. Problems that can't be rerun now stay open for another try. */
export async function proveSession(
  runner: Pick<BuildRunner, "reproduce">,
  root: string,
  session: CompletedSession,
  warn: (text: string) => void,
  resources?: Resources,
) {
  const run = keeper(session);
  const definition = join(root, "definitions", store(root, run).spec().eval);
  const proofs: Record<string, Proof> = {};
  let open = false;
  for (const { label, problems } of session.result.builds) {
    const claims = problems.flatMap((p) => {
      const saved = session.proofs?.[p.id];
      if (!p.reproduction || (saved && saved.reason !== "rerun_failed")) {
        return [];
      }
      open = true;
      const { command, shows } = p.reproduction;
      const found = session.reproductions[p.id]?.files ?? null;
      const reason = reproductionFault(shows, command, found);
      if (reason || !found) {
        proofs[p.id] = { reason: reason ?? "unusable_reproduction", runs: [] };
        return [];
      }
      return [{ id: p.id, command, shows, files: found, blamed: p.path }];
    });
    if (!claims.length) {
      continue;
    }
    try {
      const c = original(root, session, label);
      const patch = savedPatch(root, session.unblind[label], session.patches[label]);
      for (const [problem, proof] of await runner.reproduce(
        definition,
        withResources(c, resources),
        patch,
        claims,
      )) {
        proofs[problem] = proof;
      }
    } catch (error) {
      warn(
        `Reproductions for ${session.unblind[label]} weren't rerun: ${Error.isError(error) ? error.message : String(error)}\n`,
      );
    }
  }
  if (!open) {
    return proofs;
  }
  const record: ProofRecord = {
    method: "lens-proof-v1",
    session: session.session,
    createdAt: Date.now(),
    proofs,
  };
  const file = `${session.session}--${record.createdAt}.json`;
  atomic(join(folder(root, run, "lens-proofs"), file), JSON.stringify(record, null, 2));
  return proofs;
}

/** Everything about one build for its own page. */
export function buildDetail(
  root: string,
  run: BuildSnapshot,
  key: string,
  cases: ReadonlyArray<Case>,
  /** The judges now asked about these builds, in the order every page shows them. */
  context?: { question: Id; judges: ReadonlyArray<Judge> },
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
      const body = savedPatch(root, link(entry), entry.patchSha256).toString("utf8");
      changed = parsePatch(evidence(body)).map(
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
  // Another run can keep the session that covers this build.
  const current = context?.judges ?? [];
  const sessions = context
    ? listRuns(root)
        .flatMap((r) => lensSessions(root, r))
        .filter((s): s is LensSession => s.status !== "corrupt" && s.question === context.question)
    : [];

  const reviews = entry.outcome === "passed" ? reviewsOf(sessions, entry, current) : [];
  const asked = new Set(current.map(judgeKey));
  const others = judgeSeats(
    sessions
      .filter(counts)
      .filter((s) => reviews.some((r) => r.session === s.session) && !asked.has(judgeKey(s.judge)))
      .map((s) => s.judge),
  );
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
    lenses: currentLenses.map(({ id, name, asks, version, anchors }) => ({
      id,
      name,
      asks,
      version,
      anchors,
    })),
    judges: [...current, ...others].map((j) => ({
      ...namedJudge(j, sessions),
      noScore:
        entry.outcome === "passed" && asked.has(judgeKey(j))
          ? whyNoScore(sessions, entry, j)
          : null,
      // Without a question about these builds, nobody has replaced anyone.
      current: !current.length || asked.has(judgeKey(j)),
    })),
    reviews,
  };
}
