// A synthetic library of finished feature builds. No model or provider is involved.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildSnapshots, judgeBuilds, sessionRequests } from "../src/adapters/lenses.ts";
import { evalCases, questionInputs } from "../src/adapters/questions.ts";
import { startEvalServer } from "../src/adapters/server.ts";
import { listRuns, loadRuns, store } from "../src/adapters/store.ts";
import { answeredBy, buildMethod, checksMethod, checksRevision } from "../src/core/builds.ts";
import type { BuildRecord } from "../src/core/builds.ts";
import { spendingLimit } from "../src/core/budget.ts";
import { caseRevision, sha256 } from "../src/core/identity.ts";
import { judgeProof } from "../src/core/lens-proof.ts";
import type { ProofReason, ProofRun } from "../src/core/lens-proof.ts";
import type { Asked } from "../src/core/lens-reply.ts";
import { summarizeSessionTree } from "../src/core/metrics.ts";
import { trialKey } from "../src/core/matrix.ts";
import { id, parseSpec } from "../src/core/parse.ts";
import { checkMentions, parsePatch } from "../src/core/patch.ts";
import { providerLimits } from "../src/core/quota.ts";

export const models: Record<string, string> = {
  terra: "openai/gpt-6.1-terra#medium",
  opus: "claude-agent/opus#medium",
  sonnet: "claude-agent/sonnet#medium",
};
const current: Record<string, string> = {
  terra: "gpt-6.1-terra",
  opus: "claude-opus-5-6",
  sonnet: "claude-sonnet-5-6",
};
const usage = (model: string, cost: number, toolCalls = 0) =>
  summarizeSessionTree(
    [
      {
        model,
        session: "private-session",
        cost,
        toolCalls,
        errors: 0,
        tokens: { input: 1000, output: 100, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ],
    {},
  );
const source: Record<string, string> = {
  "AGENTS.md": "Keep command handlers in src/commands. Reuse src/text.ts.\n",
  "src/text.ts": "export const upper = (s: string) => s.toUpperCase();\n",
  "src/greet.ts": `import { upper } from "./text.ts";
export function greet(name: string) {
  return "Hello, " + name;
}
export const label = upper("greeter");
`,
  "src/commands/hello.ts": `import { greet } from "../greet.ts";
export default function hello(args: string[]) {
  console.log(greet(args[0] ?? "world"));
  return 0;
}
// Other commands follow this shape: parse, call the library, print, return a code.
export const usage = "hello [name]: print a greeting";
`,
};
type Files = Record<string, string | null>;
export const good: Files = {
  "src/commands/shout.ts": `import { greet } from "../greet.ts";
import { upper } from "../text.ts";
export default function shout(args: string[]) {
  console.log(upper(greet(args[0] ?? "world")));
  return 0;
}
`,
};
export const clumsy: Files = {
  "src/shouting.ts": `export function doShout(x: string) {
  let result = "";
  for (const c of x) result += c.toUpperCase();
  return result;
}
`,
};
type Build = {
  builder?: string;
  run?: string;
  caseId?: string;
  variant: string;
  rep?: number;
  files?: Files;
  end?: BuildRecord["end"]["status"];
  answered?: Array<string>;
  auxiliary?: Array<string>;
  essential?: "passed" | "failed" | "did_not_run";
  checksRevision?: string;
  caseRevision?: string;
};

export function lensOffice() {
  const office = mkdtempSync(join(tmpdir(), "lenses-"));
  const root = join(office, "evals");
  const repo = join(office, "repos/greeter");
  const write = (path: string, body: string) => {
    mkdirSync(dirname(join(office, path)), { recursive: true });
    writeFileSync(join(office, path), body);
  };
  const git = (...args: Array<string>) =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8", maxBuffer: 1e8 });
  for (const [path, body] of Object.entries(source)) {
    write("repos/greeter/" + path, body);
  }
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-qm", "Start");
  const ref = git("rev-parse", "HEAD").trim();
  const tree = git("rev-parse", "HEAD^{tree}").trim();
  function diff(files: Files) {
    for (const [path, body] of Object.entries(files)) {
      if (body === null) {
        rmSync(join(repo, path));
      } else {
        write("repos/greeter/" + path, body);
      }
    }
    git("add", "-A");
    const patch = git("diff", "--cached", "--no-renames", "--binary", "--full-index", "HEAD");
    git("reset", "-q", "--hard");
    return patch;
  }
  function define(caseId: string, extra: Record<string, unknown> = {}) {
    write(`evals/definitions/features/checks/${caseId}/check.test.ts`, "// hidden check\n");
    write(
      `evals/definitions/features/cases/${caseId}.yaml`,
      JSON.stringify({
        id: caseId,
        prompt: `Add a shout command (${caseId}) that prints the greeting in upper case.`,
        source: "private provenance",
        workspace: [{ repo: "greeter", ref }],
        build: {
          image: "sha256:" + "a".repeat(64),
          checks: [
            { id: "works", behavior: "Prints upper case", essential: true, tests: 1, command: "x" },
            { id: "extra", behavior: "Has help text", essential: false, tests: 1, command: "x" },
          ],
        },
        ...extra,
      }),
    );
  }
  function question(minReps = 2, minCases = 1, variants = ["terra", "opus"]) {
    write(
      "evals/questions/best-builder.md",
      `---\n${JSON.stringify({
        id: "best-builder",
        title: "What is each model like as a builder?",
        area: "building",
        purpose: "learn",
        decision: "Choose who builds what",
        selector: { eval: "features", cases: "all", variants, panel: "pair" },
        compare: { by: "model" },
        ruleVersion: 1,
        measures: ["total_cost"],
        settle: { minCases, minReps, profile: true },
      })}\n---\nBackground`,
    );
  }
  define("shout");
  define("yell");
  for (const [key, model] of Object.entries(models)) {
    write(
      `evals/variants/${key}.yaml`,
      JSON.stringify({
        id: key,
        model,
        environment: {
          kind: "minimal",
          skills: [],
          instructions: [],
          mcps: [],
          projectConfig: "inherit",
        },
      }),
    );
  }
  write(
    "evals/panels/pair.yaml",
    JSON.stringify({
      id: "pair",
      judges: [
        { id: "astra", model: "openai/gpt-6.3-astra#medium" },
        { id: "opus", model: "claude-agent/opus#medium" },
      ],
    }),
  );
  question();
  const evalId = id("features");
  const cases = () => evalCases(root, evalId);
  let clock = 1_797_800_000_000;
  function build(b: Build) {
    const runId = id(b.run ?? "1797800000000-builds");
    const s = store(root, runId);
    const cell = { caseId: id(b.caseId ?? "shout"), variantId: id(b.variant), rep: b.rep ?? 1 };
    const task = cases().find((c) => c.id === cell.caseId);
    if (!task?.build) {
      throw Error("Unknown case");
    }
    if (!listRuns(root).includes(runId)) {
      s.create(
        parseSpec({
          questions: [],
          eval: evalId,
          reps: 9,
          timeout: 10,
          cases: cases(),
          cells: cases().flatMap((c) =>
            Object.keys(models).flatMap((v) =>
              [1, 2, 3].map((rep) => ({ caseId: c.id, variantId: v, rep })),
            ),
          ),
          variants: Object.entries(models).map(([key, model]) => ({
            id: key,
            model,
            builder: key === b.variant ? b.builder : undefined,
            environment: {
              kind: "minimal",
              skills: [],
              instructions: [],
              mcps: [],
              projectConfig: "inherit",
            },
          })),
        }),
      );
    }
    const key = trialKey(cell);
    const createdAt = (clock += 1000);
    const model = models[b.variant];
    const body = diff(b.files ?? good);
    const end = b.end ?? "finished";
    const metrics = usage(model, 0.5);
    const outputPath = s.artifact(key, "output", "private builder message");
    const common = { metrics, sessionId: "private-session", wallMs: 60_000 };
    s.saveTrial(
      {
        ...cell,
        createdAt,
        outcome:
          end === "finished"
            ? { status: "completed", outputPath, ...common }
            : end === "timed_out"
              ? { status: "timed_out", ...common }
              : { status: "failed", exitCode: 1, reason: "provider_error", ...common },
      },
      [],
    );
    const answered = b.answered ?? [current[b.variant]];
    const patchSha256 = sha256(body);
    s.saveBuild({
      method: buildMethod,
      trialKey: key,
      createdAt,
      end: { status: end },
      wallMs: 60_000,
      model: answeredBy(
        model,
        answered,
        "provider-response",
        b.auxiliary?.map((name) => ({ model: name, purpose: "title" })) ?? null,
      ),
      roles: b.builder
        ? {
            builder: answeredBy(b.builder, ["claude-sonnet-5-6"], "claude-transcript"),
            usage: { orchestrator: usage(model, 0.3), builder: usage(b.builder, 0.2) },
            violation: null,
          }
        : undefined,
      patch: body
        ? {
            status: "saved",
            path: s.buildArtifact(key, createdAt, "patch", body),
            sha256: patchSha256,
            bytes: body.length,
            files: Object.keys(b.files ?? good).length,
            added: body.match(/^\+(?!\+\+)/gm)?.length ?? 0,
            removed: body.match(/^-(?!--)/gm)?.length ?? 0,
          }
        : { status: "no_change" },
      sessionsPath: null,
      outputPath,
      metrics,
      inputs: {
        caseRevision: b.caseRevision ?? caseRevision(task),
        promptSha256: sha256(task.prompt),
        commit: ref,
        tree,
        image: task.build.image,
        dependenciesSha256: null,
        opencode: "2.6.4",
      },
      network: [],
      cleanup: "removed",
    });
    const status = b.essential ?? "passed";
    s.saveBuildChecks({
      method: checksMethod,
      trialKey: key,
      createdAt: createdAt + 1,
      buildCreatedAt: createdAt,
      patchSha256: body ? patchSha256 : null,
      checksRevision: b.checksRevision ?? checksRevision(task.build),
      apply: body ? "applied" : "no_patch",
      cleanup: "removed",
      mentions: checkMentions(body),
      checks: task.build.checks.map((c) => {
        const own = c.essential ? status : "failed";
        return {
          id: c.id,
          behavior: c.behavior,
          essential: c.essential,
          status: own,
          reason: own === "passed" ? null : own === "failed" ? "test_failed" : "timed_out",
          tests: {
            expected: 1,
            ran: own === "did_not_run" ? 0 : 1,
            failed: own === "failed" ? 1 : 0,
            skipped: 0,
          },
          failures: own === "failed" ? ["private check name"] : [],
          exitCode: own === "passed" ? 0 : 1,
          wallMs: 5,
          output: "check output",
        };
      }),
    });
    return `${runId}/${key}`;
  }
  const runs = () => buildSnapshots(root, loadRuns(root, listRuns(root)));
  const input = () => {
    const [{ questions, catalog }] = questionInputs(root, [id("best-builder")]);
    return { q: questions[0], catalog };
  };
  const plan = (only?: Array<string>) => {
    const { q, catalog } = input();
    return sessionRequests(root, q, catalog, runs(), {
      pricing: {},
      bootstrapUsd: 0.1,
      only: only && new Set(only),
    });
  };
  /** Run every pending session with a scripted judge in place of a container. */
  async function judge(answer: (session: Session) => Reply, only?: Array<string>) {
    const sessions: Array<Session> = [];
    const outcomes: Array<boolean | "stopped" | undefined> = [];
    const warnings: Array<string> = [];
    const limits = providerLimits();
    const limit = spendingLimit(50);
    const launch = {
      settings: {},
      command: "",
      inputs: { skills: [], instructions: [], servers: {} },
    };
    for (const request of plan(only).requests) {
      let said: Reply = {};
      const runner: Parameters<typeof judgeBuilds>[0] = {
        review: (_dir, _case, { model }, _launch, { prompt, checkouts, files }, begin) => {
          begin();
          const asked: Asked = JSON.parse(files["asked.json"]);
          const session = {
            model,
            prompt,
            asked,
            patches: Object.fromEntries(
              checkouts.map(({ label, patch }) => [label, Buffer.from(patch ?? []).toString()]),
            ),
          };
          sessions.push(session);
          said = answer(session);
          const metrics = usage(model, 0.05, 12);
          const base = {
            sessionId: "judge-session",
            wallMs: 2000,
            // OpenCode can't say what the last request of a cut-off session cost.
            metrics: said.end
              ? { ...metrics, partial: true, partialReasons: ["Interrupted request"] }
              : metrics,
          };
          if (said.end === "quota_exhausted") {
            limits.block(model);
          }
          return Promise.resolve({
            result:
              said.end === "quota_exhausted"
                ? {
                    ...base,
                    answered: undefined,
                    status: said.end,
                    model,
                    provider: model.split("/")[0],
                    message: "Limit reached",
                    resetsAt: undefined,
                  }
                : said.end === "timed_out"
                  ? { ...base, answered: undefined, status: said.end, output: "" }
                  : said.end === "failed"
                    ? {
                        ...base,
                        answered: undefined,
                        status: said.end,
                        exitCode: 1,
                        reason: "provider_error" as const,
                      }
                    : {
                        ...base,
                        answered: undefined,
                        status: "completed" as const,
                        output: "Done",
                      },
            answered: answeredBy(
              model,
              said.answered ?? [
                model.startsWith("claude-agent/")
                  ? "claude-opus-5-6"
                  : model.split("/")[1].split("#")[0],
              ],
              "provider-response",
            ),
            sessions: "{}",
            reply: said.reply ?? null,
            reproductions: said.files ?? {},
            network: [],
            read: (paths) =>
              Promise.resolve(
                new Map(
                  paths.flatMap((path) => {
                    const [label, ...rest] = path.split("/");
                    const name = rest.join("/");
                    const body =
                      label === "start"
                        ? source[name]
                        : parsePatch(session.patches[label])
                            .find((f) => f.path === name)
                            ?.hunks.flatMap((h) => h.lines.map((l) => l.slice(1)))
                            .join("\n");
                    return body === undefined ? [] : [[path, body] as const];
                  }),
                ),
              ),
            dispose: () => Promise.resolve("removed" as const),
          });
        },
        reproduce: (_dir, _case, _patch, claims) => {
          if (said.unprovable) {
            return Promise.reject(Error("No container today"));
          }
          // Where the symptom shows, for the verdict this answer asks for.
          const seen: Partial<Record<ProofReason, Array<ProofRun["on"]>>> = {
            not_reproduced: [],
            also_on_start: ["build", "start"],
            not_caused_by_cited_file: ["build", "emptied"],
          };
          const shownOn = seen[said.proof ?? "proven"] ?? ["build"];
          return Promise.resolve(
            new Map(
              claims.map(({ id, shows }) => {
                const runs: Array<ProofRun> = [];
                let next = judgeProof(shows, runs);
                while (next === "build" || next === "start" || next === "emptied") {
                  const shown = shownOn.includes(next);
                  runs.push({
                    on: next,
                    showed: shown,
                    exitCode: shown ? 1 : 0,
                    timedOut: false,
                    wallMs: 210,
                    output: shown ? "TypeError: undefined is not iterable" : "HELLO, WORLD",
                  });
                  next = judgeProof(shows, runs);
                }
                return [id, { reason: next, runs }];
              }),
            ),
          );
        },
      };
      try {
        outcomes.push(
          await judgeBuilds(
            runner,
            root,
            { ...request, reservedUsd: 0.2 },
            launch,
            10,
            limits,
            limit,
            { rate: () => {}, cancelled: () => false, warn: (text) => warnings.push(text) },
          ),
        );
      } catch (error) {
        // The real dispatcher ends here. Going on stands for the owner's next command.
        outcomes.push("stopped");
        warnings.push(String(error));
      }
    }
    return { sessions, outcomes, warnings };
  }
  return {
    office,
    root,
    repo,
    ref,
    write,
    define,
    question,
    build,
    cases,
    runs,
    input,
    plan,
    judge,
    [Symbol.dispose]: () => rmSync(office, { recursive: true, force: true }),
  };
}
export type Session = {
  model: string;
  prompt: string;
  asked: Asked;
  patches: Record<string, string>;
};
export type Reply = {
  reply?: string;
  files?: Record<string, Array<{ path: string; text: string }> | null>;
  end?: "timed_out" | "failed" | "quota_exhausted";
  proof?: ProofReason;
  unprovable?: boolean;
  /** The models that answered, when they aren't the one requested. */
  answered?: Array<string>;
};
type Opinion = {
  score?: number;
  scores?: Record<string, number | "can't tell">;
  /** Reported against the build's own code, and listed under this lens. */
  problem?: { lens: string; reproduced?: boolean };
};
/** A valid reply that merges the first build with the highest simplicity score. */
export function lensReply({ asked, patches }: Session, opinion: (patch: string) => Opinion): Reply {
  const files: NonNullable<Reply["files"]> = {};
  const builds = Object.fromEntries(
    asked.labels.map((label) => {
      const { score = 4, scores = {}, problem } = opinion(patches[label]);
      const [{ path, hunks }] = parsePatch(patches[label]);
      const quote =
        hunks[0].lines.find((l) => /^\+.*\w{8}/.test(l) && !l.includes("[attribution"))?.slice(1) ??
        "";
      const problemId = `${label}1`;
      if (problem?.reproduced) {
        files[problemId] = [{ path: "run.sh", text: 'bun "$EVAL_REPO/src/cli.ts" shout\n' }];
      }
      return [
        label,
        {
          scores: Object.fromEntries(
            asked.lenses.map((lens) => {
              const own = scores[lens.id] ?? (lens.needsProblem ? 5 : score);
              return [
                lens.id,
                {
                  score: own,
                  reason:
                    own === "can't tell"
                      ? "Nothing here runs at a size that would show a difference."
                      : `The ${lens.id} of this change rests on how it adds the command.`,
                  cites: own === "can't tell" ? [] : [{ in: label, path, quote }],
                  problems: problem?.lens === lens.id ? [problemId] : [],
                },
              ];
            }),
          ),
          problems: problem
            ? [
                {
                  id: problemId,
                  lens: problem.lens,
                  title: "Crashes when no name is given",
                  who: "Anyone who runs shout without a name",
                  likelihood: "likely",
                  cost: "A stack trace instead of the default greeting",
                  path,
                  quote,
                  reproduction: problem.reproduced
                    ? { command: "sh run.sh", shows: { output: "is not iterable" } }
                    : null,
                },
              ]
            : [],
        },
      ];
    }),
  );
  const best = asked.labels.toSorted(
    (a, b) => Number(opinion(patches[b]).score ?? 4) - Number(opinion(patches[a]).score ?? 4),
  )[0];
  return {
    reply: JSON.stringify({
      builds,
      merge: {
        build: best,
        reason: `${best} reuses the existing helper and is the smallest change that does the job.`,
      },
    }),
    files,
  };
}

/** Three builders, two features, two repetitions, with every state a reader has to understand. */
export async function demoOffice() {
  const o = lensOffice();
  o.question(2, 2, ["terra", "opus", "sonnet"]);
  for (const caseId of ["shout", "yell"]) {
    for (const rep of [1, 2]) {
      o.build({ caseId, rep, variant: "terra", files: good });
      o.build({
        caseId,
        rep,
        variant: "opus",
        files: clumsy,
        answered: rep === 1 ? undefined : [],
      });
      if (caseId === "yell") {
        o.build({
          caseId,
          rep,
          variant: "sonnet",
          essential: rep === 1 ? "failed" : "did_not_run",
        });
      }
    }
  }
  o.build({ variant: "opus", rep: 3, files: clumsy, answered: ["claude-opus-5-5"] });
  o.build({ variant: "sonnet", rep: 1, end: "timed_out" });
  o.build({
    variant: "sonnet",
    rep: 2,
    files: {
      "src/commands/shout.ts": `// Written by Claude\n${good["src/commands/shout.ts"] ?? ""}`,
    },
  });
  const isClumsy = (patch: string) => patch.includes("doShout");
  await o.judge((s) => {
    const gpt = s.model.startsWith("openai"),
      yell = s.prompt.includes("(yell)");
    if (!gpt && yell && Object.values(s.patches).some(isClumsy)) {
      // One feature shows a finished review next to a failed and a waiting one.
      return s.asked.labels[0] === "A" && isClumsy(s.patches.A)
        ? { reply: "The first build is better." }
        : { end: "timed_out" };
    }
    return {
      ...lensReply(s, (patch) =>
        isClumsy(patch)
          ? {
              score: 3,
              scores: {
                "edge-cases": 2,
                tests: gpt ? 5 : 2,
                ...(gpt ? {} : { performance: "can't tell" }),
              },
              problem: { lens: "edge-cases", reproduced: gpt || !yell },
            }
          : { score: 5 },
      ),
      proof: gpt ? (yell ? "not_reproduced" : "proven") : "also_on_start",
    };
  });
  return o;
}

// Serve the demo library: bun --config=/dev/null lenses.fixture.ts [port] [web-dir]
if (import.meta.main) {
  const o = await demoOffice();
  const [port, webDir] = process.argv.slice(2);
  const server = startEvalServer({
    officeDir: o.office,
    port: Number(port ?? 8791),
    webDir,
  });
  process.stdout.write(`Synthetic builds at ${server.url.href}api/questions/best-builder\n`);
  const stop = () => {
    void server.stop(true);
    o[Symbol.dispose]();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
