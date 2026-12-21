// A synthetic library of finished feature builds. No model or provider is involved.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  judgePatches,
  patchReader,
  patchRequests,
  buildSnapshots,
} from "../src/adapters/patches.ts";
import { evalCases, questionInputs } from "../src/adapters/questions.ts";
import { startEvalServer } from "../src/adapters/server.ts";
import { listRuns, loadRuns, store } from "../src/adapters/store.ts";
import { answeredBy, buildMethod, checksMethod, checksRevision } from "../src/core/builds.ts";
import type { BuildRecord } from "../src/core/builds.ts";
import { spendingLimit } from "../src/core/budget.ts";
import { caseRevision, sha256 } from "../src/core/identity.ts";
import { summarizeSessionTree } from "../src/core/metrics.ts";
import { trialKey } from "../src/core/matrix.ts";
import { id, parseSpec } from "../src/core/parse.ts";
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

export function patchOffice() {
  const office = mkdtempSync(join(tmpdir(), "patches-"));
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
  function question(minReps = 2, minCases = 1, variants = ["terra", "opus"], policy = "all") {
    const pairs = variants.flatMap((a, i) => variants.slice(i + 1).map((b) => [a, b]));
    write(
      "evals/questions/best-builder.md",
      `---\n${JSON.stringify({
        id: "best-builder",
        title: "Which model should build a feature?",
        area: "building",
        purpose: "choose",
        decision: "Choose a builder",
        selector: { eval: "features", cases: "all", variants, panel: "pair" },
        compare: { by: "model" },
        judgePolicy: policy,
        ruleVersion: 1,
        quality: { panel: "pair", minShare: 0.6 },
        measures: ["total_cost"],
        settle: {
          minCases,
          minReps,
          criteria: pairs.map(([arm, against]) => ({
            id: `${arm}-${against}`,
            kind: "preference",
            arm,
            against,
            text: `${arm} against ${against}`,
          })),
        },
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
  const plan = (draw = 1, only?: Array<string>) => {
    const { q, catalog } = input();
    return patchRequests(root, q, catalog, runs(), {
      draw,
      reader: patchReader(root),
      pricing: {},
      bootstrapUsd: 0.1,
      only: only && new Set(only),
    });
  };
  /** Answer every pending request with a scripted judge. */
  async function judge(
    answer: (prompt: string, model: string) => string | Reply,
    draw = 1,
    only?: Array<string>,
  ) {
    const prompts: Array<string> = [];
    const outcomes: Array<boolean | undefined> = [];
    const limits = providerLimits();
    const limit = spendingLimit(50);
    for (const request of plan(draw, only).requests) {
      outcomes.push(
        await judgePatches(
          {
            cancelled: false,
            run: ({ judge: { model }, prompt }) => {
              prompts.push(prompt);
              const reply = answer(prompt, model);
              const row = typeof reply === "string" ? { output: reply } : reply;
              const base = {
                sessionId: "judge-session",
                wallMs: 2000,
                metrics: usage(model, 0.05, row.toolCalls),
                answered: answeredBy(model, ["claude-opus-5-6"], "claude-transcript"),
              };
              if (row.quota) {
                limits.block(model);
                return Promise.resolve({
                  ...base,
                  status: "quota_exhausted" as const,
                  model,
                  provider: model.split("/")[0],
                  message: "Limit reached",
                  resetsAt: undefined,
                });
              }
              return Promise.resolve(
                row.fail
                  ? { ...base, status: "failed" as const }
                  : { ...base, status: "completed" as const, output: row.output ?? "" },
              );
            },
          },
          root,
          { ...request, reservedUsd: 0.2 },
          10,
          limits,
          limit,
        ),
      );
    }
    return { prompts, outcomes };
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
type Reply = { output?: string; toolCalls?: number; quota?: boolean; fail?: boolean };

/** The text of one patch as a judge sees it. */
export function shownPatch(prompt: string, label: "A" | "B") {
  return new RegExp(`BEGIN (\\w+) patch ${label}\\n([\\s\\S]*?)\\nEND \\1`).exec(prompt)?.[2] ?? "";
}
export function reply(prompt: string, prefer: RegExp | null) {
  const a = prefer?.test(shownPatch(prompt, "A")),
    b = prefer?.test(shownPatch(prompt, "B"));
  const winner = a === b ? "tie" : a ? "A" : "B";
  const from = winner === "tie" ? "A" : winner;
  const patch = shownPatch(prompt, from);
  const cites = [
    {
      in: from,
      path: /^\+\+\+ b\/(.+)$/m.exec(patch)?.[1],
      quote: /^\+(?!\+\+)(.{8,})$/m.exec(patch)?.[1],
    },
  ];
  const same = { winner: "tie", reason: "Both are equal here.", cites: [] };
  const other = winner === "A" ? "B" : "A";
  return JSON.stringify({
    winner,
    reason:
      winner === "tie"
        ? "A and B are equally good."
        : `${winner} follows the command layout. ${other} adds its own helper outside it.`,
    aspects: {
      fit: { winner, reason: "Placement in the existing command folder decides it.", cites },
      readability: same,
      reuse: { winner, reason: "One calls the existing upper helper.", cites },
      scope: same,
    },
    suspectedBugs:
      winner === "tie"
        ? []
        : [
            {
              patch: other,
              path: "src/shouting.ts",
              quote: "result += c.toUpperCase()",
              claim: "Some letters may change length in upper case.",
            },
          ],
  });
}

/** Three builders, two features, two repetitions: passes, failures, a refusal and both kinds of vote. */
export async function demoOffice() {
  const o = patchOffice();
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
    files: { "src/commands/shout.ts": "// " + "long ".repeat(45_000) + "\n" },
  });
  await o.judge((prompt, model) =>
    reply(
      prompt,
      model.startsWith("openai") || prompt.includes("(shout)") ? /commands\/shout/ : null,
    ),
  );
  return o;
}

// Serve the demo library: bun --config=/dev/null patches.fixture.ts [port] [web-dir]
if (import.meta.main) {
  const o = await demoOffice();
  const [port, webDir] = process.argv.slice(2);
  const server = startEvalServer({
    officeDir: o.office,
    port: Number(port ?? 8791),
    webDir,
    diagnostic: "",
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
