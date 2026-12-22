import { fixtureCli } from "./cli.fixture.ts";
import { aggregateRun } from "../src/core/report.ts";
import { sha256, packetDigest } from "../src/core/identity.ts";
import { exhaustedProviders } from "../src/core/quota.ts";
import { serveFixture } from "./judge-server.fixture.ts";
import { answerKeyVersion, promptVersion } from "../src/core/blind.ts";
import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { BudgetStop, spendingLimit } from "../src/core/budget.ts";
import { planIncrement, planner, questionPlan } from "../src/core/increment.ts";
import { parseQuestion } from "../src/core/question-schema.ts";
import { parseSpec, id, parsePanel } from "../src/core/parse.ts";
import { summarizeSessionTree } from "../src/core/metrics.ts";
import { trialKey, nextReps, pendingCells } from "../src/core/matrix.ts";
import type { RunSnapshot } from "../src/core/audit.ts";
import type { Trial } from "../src/core/types.ts";
import { listJobs, store, listRuns } from "../src/adapters/store.ts";

const raw = `---
id: which
title: Which?
area: demo
purpose: choose
decision: Pick A or B
selector: {eval: demo, cases: all, variants: [a,b], panel: pair}
compare: {by: skill}
measures: [score]
settle:
  minCases: 2
  minReps: 1
  criteria:
    - {id: score, kind: compare, arm: a, against: b, text: A beats B, measure: score, op: gt}
---
`;
const question = parseQuestion(raw);
const panel = parsePanel({ id: "pair", judges: [{ id: "j", model: "paid/j" }] });
const spec = parseSpec({
  questions: [],
  cells: [],
  eval: "demo",
  reps: 1,
  timeout: 10,
  cases: [
    { id: "done", prompt: "p", size: 100 },
    { id: "big", prompt: "p", size: 300 },
    { id: "small", prompt: "p", size: 100 },
  ],
  variants: ["a", "b"].map((v) => ({
    id: v,
    model: `paid/${v}`,
    axes: { skill: v },
    environment: {
      kind: "minimal",
      projectConfig: "disable",
      skills: [],
      mcps: [],
      instructions: [],
    },
  })),
});
const catalog = { cases: spec.cases, variants: spec.variants, panels: [panel] };
function usage(cost: number) {
  return summarizeSessionTree(
    [
      {
        session: "s",
        model: "paid/a",
        cost,
        toolCalls: 0,
        errors: 0,
        tokens: { input: 1000, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
      },
    ],
    {},
  );
}
const trials = spec.variants.map((v, i): Trial => ({
  caseId: id("done"),
  variantId: v.id,
  rep: 1,
  outcome: {
    status: "completed",
    sessionId: "s",
    outputPath: "output",
    wallMs: 1,
    metrics: usage(i ? 0.1 : 0.2),
  },
}));
const snapshot: RunSnapshot = {
  runId: id("prior"),
  spec,
  trials,
  checks: [],
  grades: [
    {
      judge: panel.judges[0],
      panel: panel.id,
      processRef: sha256(""),
      packetDigest: packetDigest(spec.cases[0], {}, new Map(), {
        processRef: sha256(""),
        promptVersion: promptVersion(spec.cases[0].rubric),
        answerKeyVersion: answerKeyVersion(spec.cases[0].expect),
      }),
      unblind: {},
      seed: 1,
      status: "completed",
      draw: 1,
      promptVersion: promptVersion(undefined),
      answerKeyVersion: answerKeyVersion(undefined),
      sessionId: "s",
      wallMs: 10,
      metrics: usage(0.04),
      scores: trials.map((t) => ({
        defects: null,
        falseAlarms: null,
        missingReason: "Score only",
        voteId: crypto.randomUUID(),
        trialKey: trialKey(t),
        score: 8,
        reason: "ok",
      })),
    },
  ],
};
const input = { questions: [question], catalog };
test("budget includes judges, prices size, pairs arms, and deduplicates shared cases and panel votes", () => {
  expect(planIncrement([input], [snapshot], {}, 0.6399).cells).toBe(0);
  const exact = planIncrement([input], [snapshot], {}, 0.68);
  expect(exact).toMatchObject({
    cells: 2,
    estUsd: 0.34,
    groups: [
      { caseId: "small", cells: [{ variantId: "b" }, { variantId: "a" }], judges: [{ usd: 0.04 }] },
    ],
  });
  const two = {
    ...input,
    questions: [
      question,
      parseQuestion(
        raw.replace("id: which", "id: other").replace("cases: all", "cases: [done,big]"),
      ),
    ],
  };
  const shared = planIncrement([two], [snapshot], {}, 2);
  expect(shared.groups[0]).toMatchObject({
    caseId: "big",
    estUsd: 0.64,
    cells: [{ questions: ["which", "other"] }, { questions: ["which", "other"] }],
  });
  expect(shared.groups).toHaveLength(1);
  expect(planIncrement([input], [], {}, 2).estUsd).toBeNull();
  expect(() => planIncrement([input], [], {}, -1)).toThrow();
});
test("cold arms use measured tokens at their own rate; unknown prices never produce a half pair", () => {
  const cold = {
    ...input,
    catalog: {
      ...catalog,
      variants: catalog.variants.map((v) => (v.id === "a" ? { ...v, model: "paid/c" } : v)),
    },
  };
  const plan = planIncrement([cold], [snapshot], { "paid/c": { input: 500 } }, 2);
  expect(plan.groups[0]).toMatchObject({
    caseId: "done",
    estUsd: 0.53,
    judges: [{ usd: 0.03, basis: "scaled-request" }],
    cells: [
      {
        variantId: "a",
        subject: { source: "unobserved", basis: "case-size", repriced: true, usd: 0.5 },
      },
    ],
  });
  expect(planIncrement([cold], [snapshot], {}, 2).cells).toBe(0);
});
test("next reps reserve planned and recorded indexes independently and resume exactly the snapshot", () => {
  const cells = trials.map(({ caseId, variantId }, i) => ({ caseId, variantId, rep: 3 + i }));
  const next = nextReps([snapshot, { ...snapshot, spec: { ...spec, cells } }]);
  expect(next(id("done"), id("b"))).toBe(5);
  expect(next(id("small"), id("b"))).toBe(1);
  expect(pendingCells({ ...spec, cells }, [{ ...trials[0], rep: 3 }], {})).toEqual([cells[1]]);
  const q = { ...question, settle: { ...question.settle, minReps: 2 } };
  const selected = questionPlan(
    [{ ...input, questions: [q] }],
    planner([snapshot], {}, 2, { caseId: id("small"), variants: [id("b")], judges: ["paid/j"] }),
  );
  expect(selected).toMatchObject({
    cells: 1,
    groups: [{ cells: [{ variantId: "b", rep: 1 }], judges: [{ model: "paid/j" }] }],
  });
  const plan = planIncrement([{ ...input, questions: [q] }], [snapshot], {}, 2);
  expect(plan.groups.map((g) => g.caseId)).toEqual([id("small"), id("big")]);
  expect(plan.caseOrder).toEqual([{ eval: id("demo"), cases: ["small", "done", "big"].map(id) }]);
  const reversed = planIncrement(
    [{ questions: [q], catalog: { ...catalog, cases: [...catalog.cases].reverse() } }],
    [snapshot],
    {},
    2,
  );
  expect(reversed.caseOrder).toEqual(plan.caseOrder);
  expect(reversed.groups).toEqual(plan.groups);
  const repeat = planIncrement([{ ...input, questions: [q] }], [snapshot], {}, 4);
  expect(repeat.groups.find((g) => g.caseId === "done")?.cells.map((c) => c.rep)).toEqual([2, 2]);
});
test("first comparison uses an explicit guarded price only for missing observations", () => {
  const filters = { caseId: id("small"), bootstrapUsd: 0.25 };
  const preview = (budget: number) => questionPlan([input], planner([], {}, budget, filters));
  expect(() => planner([], {}, null, filters)).toThrow("--budget");
  expect(() => planner([], {}, 2, { ...filters, reps: 2 })).toThrow("one repetition");
  expect(preview(0.99).cells).toBe(0);
  const plan = preview(1);
  expect(plan).toMatchObject({ cells: 2, estUsd: 0.75, guard: { reservedUsd: 1 } });
  const group = plan.groups[0];
  for (const price of [...group.cells.map((c) => c.subject), ...group.judges]) {
    expect(price).toMatchObject({ usd: 0.25, source: "unobserved", basis: "bootstrap" });
  }
  expect(questionPlan([input], planner([snapshot], {}, 2, filters)).estUsd).toBe(0.34);
});

test("measured spend blocks further calls and incomplete pricing fails closed", () => {
  const limit = spendingLimit(1);
  limit.record(usage(0.8));
  expect(() => limit.beforeBundle(0.2)).not.toThrow();
  expect(() => limit.beforeBundle(0.22)).toThrow(BudgetStop);
  expect(() => limit.record(usage(0.21))).toThrow(BudgetStop);
  expect(() => spendingLimit(1).record(summarizeSessionTree([], {}))).toThrow("incomplete");
});

test.each([false, true])(
  "CLI binds unselected cases and refuses stale pair keys (budget stop: %s)",
  (stop) => {
    const office = mkdtempSync(join(tmpdir(), "eval-budget-")),
      root = join(office, "evals"),
      bin = join(office, "fake"),
      log = join(office, "calls");
    try {
      for (const dir of ["definitions/demo/cases", "variants", "panels", "questions"]) {
        mkdirSync(join(root, dir), { recursive: true });
      }
      for (const v of spec.variants) {
        writeFileSync(join(root, `variants/${v.id}.yaml`), JSON.stringify(v));
      }
      for (const c of spec.cases) {
        writeFileSync(join(root, `definitions/demo/cases/${c.id}.yaml`), JSON.stringify(c));
      }
      const held = { id: id("held"), model: "unavailable/judge" };
      writeFileSync(join(root, "panels/pair.yaml"), JSON.stringify(panel));
      writeFileSync(join(root, "questions/which.md"), raw);
      const prior = store(root, snapshot.runId);
      prior.create(spec);
      for (const t of trials) {
        prior.saveTrial(t, []);
      }
      prior.saveGrade(snapshot.grades[0]);
      prior.saveGrade({
        ...snapshot.grades[0],
        judge: held,
        model: held.model,
        status: "quota_exhausted",
        metrics: undefined,
        sessionId: undefined,
        provider: "unavailable",
        message: "quota",
        wallMs: 1,
        scores: [],
      });
      const cli = (...args: Array<string>) =>
        fixtureCli(
          [
            process.execPath,
            "--no-env-file",
            "--config=/dev/null",
            join(import.meta.dir, "../src/cli.ts"),
            ...args,
          ],
          {
            cwd: office,
            env: {
              HOME: office,
              OFFICE_DIR: office,
              OFFICE_EVALS_OPENCODE_BIN: bin,
              OFFICE_EVALS_REVIEW_CONCURRENCY: "1",
              OFFICE_EVALS_PROVIDER_PAID_CONCURRENCY: "1",
              PATH: process.env.PATH,
            },
          },
        );
      for (const args of [
        ["run", "demo", "--variants", "a"],
        ["grade", "prior", "--panel", "pair"],
        ["run", "--question", "which"],
      ]) {
        expect(cli(...args).stderr.toString()).toContain("require --budget");
      }
      const args = [
        "run",
        "--question",
        "which",
        "--budget",
        "0.68",
        "--case",
        "small",
        "--variants",
        "a,b",
        "--judges",
        "paid/j",
      ];
      if (!stop) {
        const preview = () => cli(...args, "--dry-run");
        const before = preview();
        const plan = /Plan ID: ([a-f0-9]{64})/.exec(before.stderr.toString())?.[1] ?? "";
        expect(plan).toHaveLength(64);
        const extra = join(root, "definitions/demo/cases/extra.yaml");
        writeFileSync(extra, "id: extra\nprompt: unselected");
        const after = preview();
        expect(JSON.parse(after.stdout.toString()).groups).toEqual(
          JSON.parse(before.stdout.toString()).groups,
        );
        expect(JSON.parse(after.stdout.toString()).caseOrder).not.toEqual(
          JSON.parse(before.stdout.toString()).caseOrder,
        );
        expect(cli(...args, "--plan", plan).exitCode).toBe(6);
        rmSync(extra);
      }
      const narrow = [
        "run",
        "demo",
        "--case",
        "small",
        "--variants",
        "a",
        "--judges",
        "paid/j",
        "--dry-run",
      ];
      writeFileSync(
        join(root, "panels/pair.yaml"),
        JSON.stringify({ ...panel, judges: [held, ...panel.judges] }),
      );
      const blockedPlan = cli(...args.slice(0, -2), "--dry-run");
      expect(blockedPlan.exitCode).toBe(3);
      expect(JSON.parse(blockedPlan.stdout.toString()).cells).toBe(0);
      writeFileSync(join(root, "panels/pair.yaml"), JSON.stringify(panel));
      const timePreview = cli(...narrow, "--budget", "0.46");
      expect(timePreview.stderr.toString()).toContain("basis:");
      expect(JSON.parse(timePreview.stdout.toString())).toMatchObject({
        cells: 1,
        estUsd: 0.23,
        groups: [
          {
            caseId: "small",
            cells: [{ variantId: "a", rep: 1, questions: ["which"] }],
            judges: [{ model: "paid/j" }],
          },
        ],
      });
      expect(JSON.parse(cli(...narrow, "--budget", "0.42").stdout.toString()).cells).toBe(0);
      expect(
        JSON.parse(
          cli(...narrow.map((v) => (v === "paid/j" ? "unavailable/judge" : v))).stdout.toString(),
        ).cells,
      ).toBe(0);
      expect(JSON.parse(cli(...args, "--dry-run").stdout.toString())).toMatchObject({
        cells: 2,
        estUsd: 0.34,
      });
      expect(listRuns(root)).toHaveLength(1);
      writeFileSync(
        bin,
        `#!/usr/bin/env bun
${serveFixture}
import {Database} from "bun:sqlite";
import {appendFileSync} from "node:fs";
const prompt=await Bun.stdin.text(),model=process.argv[process.argv.indexOf("--model")+1];
appendFileSync(${JSON.stringify(log)},model+"\\n");
const db=new Database(process.env.OPENCODE_DB);
db.run("create table session_v2(id,parent_id)");
db.run("create table session_message(id,session_id,type,data)");
db.run("create table session_part(message_id,type,data)");
db.run("insert into session_v2 values ('s',NULL)");
db.run("insert into session_message values ('m','s','assistant',?)",[JSON.stringify({model:{providerID:"paid",id:"a"},cost:${stop ? 0.32 : 0.01},tokens:{input:1,output:0,reasoning:0,cache:{read:0,write:0}}})]);
db.close();
const text=prompt.startsWith("Compare")?"\\x60\\x60\\x60json\\n"+JSON.stringify({winner:"none",differences:[],summary:"No difference. Bearer long-Secret91-pair-sentinel"})+"\\n\\x60\\x60\\x60":prompt.startsWith("Evaluate")?JSON.stringify(JSON.parse(prompt.split("\\n")[1]).candidates.map(({label})=>({label,reason:"ok",score:8}))):"answer";
console.log(JSON.stringify({type:"text",sessionID:"s",part:{text}}));`,
        { mode: 0o700 },
      );
      const result = cli(...args);
      if (stop) {
        expect(result.exitCode).toBe(4);
        expect(result.stderr.toString()).toContain("next request would exceed");
        const job = listJobs(root).recent[0];
        expect(job).toMatchObject({
          state: "budget_stopped",
          spentUsd: 0.32,
          cells: { planned: 2, done: 1, running: [] },
          votes: { planned: 1, done: 0, running: [] },
        });
        const stopped = store(root, job.runIds[0]);
        expect(stopped.trials().map((t) => t.variantId)).toEqual([id("b")]);
        expect(stopped.spec().cells.map((c) => c.variantId)).toEqual([id("b")]);
        expect(stopped.grades()).toHaveLength(0);
        expect(readFileSync(log, "utf8")).toBe("paid/b\n");
        writeFileSync(
          join(root, "questions/which.md"),
          raw.replace("cases: all", "cases: [done,small]"),
        );
        const next = JSON.parse(
          cli("run", "--question", "which", "--budget", "2", "--dry-run").stdout.toString(),
        );
        expect(next).toMatchObject({
          groups: [
            {
              caseId: "small",
              cells: expect.arrayContaining([expect.objectContaining({ variantId: "a", rep: 1 })]),
            },
          ],
        });
        return;
      }
      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString().indexOf('"budget"')).toBeLessThan(
        result.stdout.toString().indexOf("Run "),
      );
      expect(readFileSync(log, "utf8")).toBe("paid/b\npaid/a\npaid/j\n");
      const created = store(root, id(listRuns(root).find((v) => v !== "prior")));
      expect(listJobs(root).recent).toMatchObject([
        {
          kind: "run",
          state: "completed",
          budgetUsd: 0.68,
          estimatedUsd: 0.34,
          spentUsd: 0.03,
          questions: ["which"],
          cells: { planned: 2, done: 2 },
          votes: { planned: 1, done: 1 },
        },
      ]);
      expect(created.grades()).toMatchObject([{ judge: { id: "j" }, draw: 1 }]);
      expect(created.grades()[0].scores).toHaveLength(2);
      expect(
        cli(
          "run",
          "--budget",
          "1",
          "--resume",
          listRuns(root).find((v) => v !== "prior") ?? "",
        ).stdout.toString(),
      ).toContain("0 pending");
      expect(created.spec().questions).toEqual([id("which")]);
      const gradeArgs = [
        "grade",
        listRuns(root).find((v) => v !== "prior") ?? "",
        "--judges",
        "paid/j",
        "--seed",
        "2",
        "--budget",
      ];
      expect(JSON.parse(cli(...gradeArgs, "0.018", "--dry-run").stdout.toString())).toEqual([]);
      expect(JSON.parse(cli(...gradeArgs, "0.05", "--dry-run").stdout.toString())).toMatchObject([
        { judge: { model: "paid/j" } },
      ]);
      expect(cli(...gradeArgs, "0.018").exitCode).toBe(4);
      expect(created.grades()).toHaveLength(1);
      expect(cli(...gradeArgs, "0.019").exitCode).toBe(4);
      expect(created.grades()).toHaveLength(1);
      expect(cli(...gradeArgs, "0.05").exitCode).toBe(0);
      expect(listJobs(root).recent[0]).toMatchObject({
        budgetUsd: 0.05,
        spentUsd: 0.01,
        votes: { planned: 1, done: 1 },
      });
      expect(created.grades()).toHaveLength(2);
      const pairDoc = raw
        .replace(
          "compare: {by: skill}",
          "ruleVersion: 2\nquality: {panel: pair, minShare: 0.7}\ncompare: {by: model}",
        )
        .replace("kind: compare", "kind: preference")
        .replace(", measure: score, op: gt", "");
      writeFileSync(join(root, "questions/which.md"), pairDoc);
      const compare = [
        "grade",
        "--pairwise",
        "--question",
        "which",
        "--case",
        "small",
        "--budget",
        "1",
      ];
      expect(JSON.parse(cli(...compare, "--dry-run").stdout.toString())).toMatchObject({
        pairs: 1,
        votes: 1,
      });
      expect(cli(...compare, "--allow-peak-price", "--dry-run").stderr.toString()).toContain(
        "requires --only-keys",
      );
      mkdirSync(join(root, "process-references"));
      writeFileSync(join(root, "process-references/process.md"), "Judge the evidence.");
      writeFileSync(
        join(root, "panels/calibration.yaml"),
        JSON.stringify({
          ...panel,
          id: "calibration",
          processReference: "process-references/process.md",
          judges: [held],
        }),
      );
      expect(
        JSON.parse(cli(...compare, "--panel", "calibration", "--dry-run").stdout.toString()),
      ).toMatchObject({ votes: 0 });
      const preview: { requests: Array<{ judges: Array<{ key: string }> }> } = JSON.parse(
        cli(...compare, "--dry-run").stdout.toString(),
      );
      expect(
        JSON.parse(
          cli(
            ...compare,
            "--skip-keys",
            preview.requests[0].judges[0].key,
            "--dry-run",
          ).stdout.toString(),
        ),
      ).toMatchObject({ votes: 0 });
      expect(cli(...compare, "--skip-keys", "typo", "--dry-run").exitCode).toBe(1);
      expect(cli(...compare, "--only-keys", "missing", "--dry-run").exitCode).toBe(1);
      const review = created.trials()[0].outcome;
      if (review.status !== "completed") {
        throw Error("missing review");
      }
      const artifact = created.path(review.outputPath),
        original = readFileSync(artifact);
      for (const flag of ["--only-keys", "--skip-keys"]) {
        const args = [...compare, flag, preview.requests[0].judges[0].key];
        const plan = /Plan ID: ([a-f0-9]{64})/.exec(
          cli(...args, "--dry-run").stderr.toString(),
        )?.[1];
        if (!plan) {
          throw Error("missing pair plan");
        }
        writeFileSync(artifact, "changed");
        expect(cli(...args, "--dry-run").exitCode).toBe(1);
        expect(cli(...args, "--plan", plan).exitCode).toBe(6);
        writeFileSync(artifact, original);
      }
      const blocked = cli(
        ...compare.slice(0, -1),
        "0.001",
        "--only-keys",
        preview.requests[0].judges[0].key,
      );
      expect(blocked.exitCode).toBe(4);
      expect(blocked.stderr.toString()).toContain("keys blocked");
      expect(cli(...compare, "--only-keys", preview.requests[0].judges[0].key).exitCode).toBe(0);
      expect(JSON.stringify(created.pairs())).not.toContain("pair-sentinel");
      expect(created.pairs()).toMatchObject([
        { status: "completed", result: { preference: "none" } },
      ]);
      expect(created.grades()).toHaveLength(2);
      expect(JSON.parse(cli(...compare, "--dry-run").stdout.toString())).toMatchObject({
        pairs: 0,
        votes: 0,
      });
      expect(
        JSON.parse(cli("questions", "which", "--format", "json").stdout.toString()),
      ).toMatchObject({
        quality: { groups: [{ total: 1, none: 1, arm: { share: 0 }, against: { share: 0 } }] },
      });
      const valid = readFileSync(bin, "utf8");
      writeFileSync(bin, valid.replace("summary:", "sumary:"));
      const invalid = cli(...compare, "--seed", "9");
      expect(invalid.exitCode).toBe(1);
      expect(invalid.stderr.toString()).toContain("Invalid pair verdict:");
      expect(created.attempts()).toMatchObject([{ status: "invalid" }]);
      const report: { judges: Array<{ model: string }> } = JSON.parse(
        cli("audit", "--format", "json").stdout.toString(),
      );
      expect(report.judges.find((j: { model: string }) => j.model === "paid/j")).toMatchObject({
        invalid: 1,
        requests: 5,
        invalidRate: 0.2,
      });
      expect(created.pairs()).toHaveLength(1);
      expect(listJobs(root).recent[0]).toMatchObject({ spentUsd: 0.01, state: "failed" });
      // A completed judge must settle measured spend even when its estimate was low.
      writeFileSync(bin, valid.replace("cost:0.01,", "cost:1.1,"));
      expect(cli(...compare, "--seed", "10").exitCode).toBe(4);
      expect(listJobs(root).recent[0]).toMatchObject({ spentUsd: 1.1, state: "budget_stopped" });
      expect(created.pairs()).toHaveLength(2);
      writeFileSync(join(root, "questions/which.md"), raw.replace("minCases: 2", "minCases: 3"));
      writeFileSync(
        bin,
        `#!/usr/bin/env bun
${serveFixture}
import {appendFileSync} from "node:fs";
appendFileSync(${JSON.stringify(log)},"stop\\n");
console.error("HTTP 402");`,
      );
      expect(cli("run", "--question", "which", "--budget", "2").exitCode).toBe(3);
      expect(readFileSync(log, "utf8")).toBe(
        "paid/b\npaid/a\npaid/j\npaid/j\npaid/j\npaid/j\npaid/j\nstop\n",
      );
    } finally {
      rmSync(office, { recursive: true, force: true });
    }
  },
);

test("the limiting alarm criterion outranks cheaper defects, including provisional controls", () => {
  const cases = catalog.cases.map((c) => ({
    ...c,
    expect:
      c.id === "big"
        ? { kind: "clean" as const, provisional: true }
        : { kind: "defects" as const, defects: [{ id: id("bug"), description: "bug" }] },
  }));
  const graded = {
    ...snapshot,
    spec: { ...spec, cases },
    grades: snapshot.grades
      .filter((g) => g.status === "completed")
      .map((g) => ({
        ...g,
        answerKeyVersion: answerKeyVersion(cases[0].expect),
        packetDigest: packetDigest(cases[0], g.unblind, new Map(), {
          ...g,
          answerKeyVersion: answerKeyVersion(cases[0].expect),
        }),
        status: "completed" as const,
        scores: g.scores.map((s) => ({
          ...s,
          defects: [{ id: id("bug"), found: true }],
          falseAlarms: [],
        })),
      })),
  };
  const alarms = parseQuestion(
    raw.replace("measure: score", "measure: false_alarms").replace("op: gt", "op: lte"),
  );
  {
    const q = alarms;
    const evalId = { questions: [q], catalog: { ...catalog, cases } };
    const plan = planIncrement([evalId], [graded], {}, 2);
    expect(plan.groups.map((g) => g.caseId)).toEqual([id("big")]);
    expect(plan.groups[0].cells.every((c) => c.subject.source === "observed")).toBe(true);
    const more = { ...evalId, questions: [{ ...q, settle: { ...q.settle, minReps: 2 } }] };
    expect(planIncrement([more], [graded], {}, 5).groups.some((g) => g.caseId === "done")).toBe(
      false,
    );
  }
});

test("unseen controls precede repeats even without structured history; confirmed controls win within a round", () => {
  const q = parseQuestion(
    raw
      .replace("measure: score", "measure: false_alarms")
      .replace("op: gt", "op: lte")
      .replace("minReps: 1", "minReps: 2"),
  );
  const cases = catalog.cases.map((c) => ({
    ...c,
    expect: { kind: "clean" as const, provisional: c.id !== "big" },
  }));
  const evalId = { questions: [q], catalog: { ...catalog, cases } };
  const plan = planIncrement([evalId], [snapshot], {}, 2);
  expect(plan.groups.map((g) => g.caseId)).toEqual([id("big"), id("small")]);
  for (const g of plan.groups) {
    expect(g.cells.map((c) => c.variantId)).toEqual([id("b"), id("a")]);
  }
  const provisional = cases.map((c) => ({
    ...c,
    expect: { kind: "clean" as const, provisional: true },
  }));
  const equal = planIncrement(
    [{ ...evalId, catalog: { ...catalog, cases: provisional } }],
    [snapshot],
    {},
    2,
  );
  expect(equal.groups.map((g) => g.caseId)).toEqual([id("small"), id("big")]);
});

test("only required judges are planned; the saved work of an extra judge changes no plan", () => {
  const extra = { id: id("extra"), model: "other/reviewer" };
  const library = (judges: typeof panel.judges, alsoCount?: typeof panel.judges) => ({
    ...input,
    catalog: { ...catalog, panels: [{ ...panel, judges, alsoCount }] },
  });
  const saved = {
    ...snapshot,
    grades: [...snapshot.grades, ...snapshot.grades.map((g) => ({ ...g, judge: extra }))],
  };
  const today = planIncrement([library(panel.judges)], [saved], {}, 2);
  expect(planIncrement([library(panel.judges, [extra])], [saved], {}, 2)).toEqual(today);
  expect(today.groups.flatMap((g) => g.judges.map((j) => j.model))).toEqual(["paid/j"]);
  const both = planIncrement([library([...panel.judges, extra])], [saved], {}, 2);
  expect(both.groups[0].judges).toHaveLength(2);
  // The judge that is asked has graded nothing, so the graded case doesn't count as done.
  const swapped = library([extra], panel.judges);
  const other = { ...saved, runId: id("other"), trials: [], grades: saved.grades.slice(1) };
  expect(planIncrement([swapped], [snapshot, other], {}, 2).groups).toHaveLength(2);
  // Naming the required judges is enough; it used to stop on every other panel member.
  const only = (item: typeof input) => {
    const work = planner([saved], {}, 2, { judges: ["paid/j"] });
    return questionPlan([item], work);
  };
  expect(only(library(panel.judges, [extra])).cells).toBeGreaterThan(0);
  expect(only(library([...panel.judges, extra])).stops).toEqual([
    "Missing required judge for which",
  ]);
});

test("budget planning holds a quota-exhausted provider across panels despite later success until release or reset", () => {
  const peer = { id: id("peer"), model: "other/reviewer" };
  const mixed = {
    ...input,
    catalog: { ...catalog, panels: [{ ...panel, judges: [peer, ...panel.judges] }] },
  };
  const old = { ...snapshot.grades[0], judge: peer, createdAt: 1 };
  const stop = {
    ...old,
    judge: { id: id("blocked"), model: "other/different" },
    createdAt: 2,
    status: "quota_exhausted" as const,
    metrics: undefined,
    sessionId: undefined,
    provider: "other",
    model: "other/different",
    wallMs: 1,
    message: "quota",
    scores: [] as const,
  };
  const plan = (createdAt: number) =>
    planIncrement(
      [mixed],
      [{ ...snapshot, grades: [stop, ...snapshot.grades, { ...old, createdAt }] }],
      {},
      2,
    );
  for (const time of [1, 3]) {
    expect(plan(time).groups).toEqual([]);
    expect(plan(time).stops).toContain("quota_exhausted: other");
  }
  const runs = [{ ...snapshot, grades: [{ ...stop, resetsAt: 50 }] }];
  expect(exhaustedProviders(runs, new Map(), 49).has("other")).toBe(true);
  expect(exhaustedProviders(runs, new Map(), 50).has("other")).toBe(false);
  expect(exhaustedProviders(runs, new Map([["other", 3]]), 4).has("other")).toBe(false);
  const optional = {
    ...input,
    catalog: { ...catalog, panels: [{ ...panel, alsoCount: [peer] }] },
  };
  expect(
    planIncrement([optional], [{ ...snapshot, grades: [old, stop, ...snapshot.grades] }], {}, 2)
      .cells,
  ).toBeGreaterThan(0);
});

test("matrix preview and dispatch agree at the cap and with a high historical peak", () => {
  const costly = {
    ...snapshot,
    trials: [
      ...trials,
      ...trials,
      ...trials,
      { ...trials[0], outcome: { ...trials[0].outcome, metrics: usage(4) } },
    ],
  };
  expect(planner([costly], {}, 100).matrix(spec)[0].subject?.factor).toBeGreaterThan(3);
  for (let i = 1; i <= 80; i++) {
    const cap = i / 10;
    const work = planner([costly], {}, cap);
    const cells = work.matrix(spec);
    const limit = spendingLimit(cap);
    expect(work.guard.reservedUsd ?? Infinity).toBeLessThanOrEqual(cap + 1e-12);
    for (const c of cells.reverse()) {
      limit.beforeBundle(c.subject?.reservedUsd ?? null);
      limit.record(usage((c.subject?.usd ?? 0) * 0.99));
    }
    if (cells.length < 6) {
      expect([...work.stops].join()).toContain("budget_stopped");
    }
  }
});

test("costs include archived attempts without adding trials or votes", () => {
  const [trial] = trials;
  const interrupted = {
    ...trial,
    outcome: {
      status: "failed" as const,
      reason: "interrupted" as const,
      exitCode: null,
      wallMs: 2,
      metrics: usage(0.25),
    },
  };
  const attempt = {
    ...snapshot.grades[0],
    scores: [],
    status: "invalid",
    unblind: { "Candidate A": trialKey(trial) },
    metrics: usage(0.05),
  };
  const report = aggregateRun({
    ...snapshot,
    trials: [trial],
    grades: [],
    reviewAttempts: [interrupted],
    attempts: [attempt],
  });
  expect(report.costs.total.usd).toBeCloseTo(0.5);
  expect(report.trials).toHaveLength(1);
  expect(report.variants[0].meanScore).toBeNull();
});

test("current corrected packets set prices without retired or tool-using observations", () => {
  const corrected = { ...spec.cases[0], rubric: { criteria: ["correctness"] } };
  const unblind = { "Candidate A": trialKey(trials[0]) };
  const revision = {
    processRef: sha256(""),
    answerKeyVersion: answerKeyVersion(corrected.expect),
    promptVersion: promptVersion(corrected.rubric),
  };
  const grade = {
    ...snapshot.grades[0],
    ...revision,
    unblind,
    packetDigest: packetDigest(corrected, unblind, new Map(), revision),
  };
  const history = {
    ...snapshot,
    grades: [
      ...Array.from({ length: 5 }, () => ({ ...grade, metrics: usage(0.02) })),
      { ...grade, metrics: { ...usage(2), toolCalls: 1 } },
      { ...grade, packetDigest: sha256("retired"), metrics: usage(4) },
    ],
  };
  const quote = planner([history], {}, 1)
    .evalPrices(spec.eval, [corrected])
    .grade(grade.judge.model, 1, grade.promptVersion);
  expect(quote?.usd).toBeCloseTo(0.02);
  expect(quote?.reservedUsd).toBeCloseTo(0.02);
});
