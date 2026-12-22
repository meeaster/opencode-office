import { runQuestions } from "../src/core/web-evidence.ts";
import { auditCommand, readAudits } from "../src/adapters/audits.ts";
import { audit } from "./audit.fixture.ts";
import { fixtureCli } from "./cli.fixture.ts";
import { sha256, packetDigest } from "../src/core/identity.ts";
import { seedPrices, recordUsage } from "./prices.fixture.ts";
import { serveFixture } from "./judge-server.fixture.ts";

import { modelName } from "../src/core/model-name.ts";
import type { Json } from "../src/core/types.ts";
import { test, expect } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
  chmodSync,
  readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startEvalServer } from "../src/adapters/server.ts";
import { listRuns, store } from "../src/adapters/store.ts";
import { verdict } from "../src/adapters/judges.ts";
import { promptVersion, answerKeyVersion, buildBlindBundles } from "../src/core/blind.ts";
import {
  id,
  object,
  parseCase,
  parseVariant,
  parseGrade,
  parseMetrics,
  parseSpec,
  parseTrial,
} from "../src/core/parse.ts";
import { parseQuestion } from "../src/core/question-schema.ts";
import { evaluateQuestion, summary } from "../src/core/questions.ts";
import { trialKey } from "../src/core/matrix.ts";
import { cacheNote } from "../src/core/costs.ts";
import { summarizeSessionTree } from "../src/core/metrics.ts";
import type { RunSnapshot } from "../src/core/audit.ts";

const retain = { kind: "retain", arm: "new", against: "none" };
const compare = {
  kind: "compare",
  measure: "score",
  op: "gt",
  arm: "new",
  against: "none",
  scope: "any_model",
};
const threshold = {
  kind: "threshold",
  measure: "important_false_alarms",
  op: "lte",
  arm: "new",
  value: 1,
};
const rank = { kind: "rank", tiePoints: 0.5 };
function documentFor(rules: Array<Record<string, Json>>, extra: Record<string, Json> = {}) {
  return (
    "---\n" +
    JSON.stringify({
      id: "q",
      title: "Which?",
      purpose: "guard",
      area: "review",
      decision: "keep or revert",
      selector: { eval: "demo", cases: "all", variants: ["a", "b"], panel: "p" },
      compare: { by: "skill" },
      measures: ["score"],
      settle: {
        minCases: 2,
        minReps: 1,
        criteria: rules.map((r, i) => ({ id: `c${i}`, text: `Rule ${i}`, ...r })),
      },
      ...extra,
    }) +
    "\n---\nBackground"
  );
}
const raw = documentFor([retain, compare, threshold]);
const variant = { model: "paid/model", environment: { kind: "personal" } };
const spec = parseSpec({
  questions: [],
  cells: [],
  eval: "demo",
  reps: 1,
  timeout: 10,
  cases: [
    {
      id: "bug",
      prompt: "review",
      expect: {
        kind: "defects",
        defects: [
          { id: "x", description: "Bug X" },
          { id: "y", description: "Bug Y" },
        ],
      },
    },
    { id: "clean", prompt: "review", expect: { kind: "clean" } },
  ],
  variants: [
    { ...variant, id: "a", axes: { skill: "new" } },
    { ...variant, id: "b", axes: { skill: "none" } },
  ],
});
const catalog = {
  cases: spec.cases,
  variants: spec.variants,
  panels: [{ id: id("p"), judges: [{ id: id("j"), model: "paid/judge" }] }],
};
function metrics(cost: number) {
  return summarizeSessionTree(
    [
      {
        model: "paid/model",
        session: "s",
        cost,
        tokens: { input: 1, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
        toolCalls: 0,
        errors: 0,
      },
    ],
    {},
  );
}
function run(runId = "r", swap = false, unstructured = false, cases = spec.cases): RunSnapshot {
  const trials = cases.flatMap((c) =>
    spec.variants.map((v) =>
      parseTrial({
        createdAt: 1,
        caseId: c.id,
        rep: 1,
        variantId: v.id,
        outcome: {
          status: "completed",
          outputPath: "out",
          sessionId: "s",
          wallMs: 1,
          metrics: metrics(v.id === "a" ? 0.2 : 0.1),
        },
      }),
    ),
  );
  const grades = cases.map((task) =>
    parseGrade({
      createdAt: 1,
      status: "completed",
      draw: 1,
      sessionId: "s",
      wallMs: 1,
      promptVersion: promptVersion(task.rubric),
      answerKeyVersion: answerKeyVersion(task.expect),
      panel: "p",
      judge: { id: "j", model: "paid/judge" },
      seed: 1,
      processRef: sha256(""),
      packetDigest: packetDigest(task, {}, new Map(), {
        processRef: sha256(""),
        promptVersion: promptVersion(task.rubric),
        answerKeyVersion: answerKeyVersion(task.expect),
      }),
      unblind: {},
      metrics: metrics(0.04),
      scores: trials.flatMap<Json>((t) => {
        if (t.caseId !== task.id) {
          return [];
        }
        const a = t.variantId === "a";
        const base = {
          voteId: crypto.randomUUID(),
          trialKey: trialKey(t),
          score: a ? 8 : 7.5,
          reason: "ok",
        };
        if (unstructured) {
          return [{ ...base, defects: null, falseAlarms: null, missingReason: "Score only" }];
        }
        const found = swap && a ? "y" : "x";
        return [
          {
            ...base,
            defects:
              task.expect?.kind === "defects"
                ? task.expect.defects.map((d) => ({ id: d.id, found: d.id === found }))
                : [],
            falseAlarms:
              task.id === "clean"
                ? [
                    { severity: "important", text: "one" },
                    { severity: "nit", text: "two" },
                  ]
                : [],
          },
        ];
      }),
    }),
  );
  return { spec: { ...spec, cases }, trials, grades, checks: [], runId: id(runId) };
}
test("question front matter, axes, expectations and closed criterion schema reject ambiguous inputs", () => {
  expect(parseQuestion(raw)).toMatchObject({ body: "Background" });
  for (const input of [
    raw.slice(4),
    documentFor([]),
    documentFor([{ kind: "expression" }]),
    documentFor([{ ...compare, margin: -1 }]),
    documentFor([{ ...threshold, op: "eval" }]),
    documentFor([{ ...rank, tiePoints: "1" }]),
    documentFor([retain], { measures: ["made_up"] }),
    documentFor([retain], { purpose: "other" }),
  ]) {
    expect(() => parseQuestion(input)).toThrow();
  }
  expect(() => parseVariant({ ...variant, id: "x", axes: { skill: 2 } })).toThrow();
  for (const bad of [
    { kind: "clean", defects: [] },
    { kind: "clean", provisional: "true" },
    { kind: "defects", defects: [] },
    { kind: "other" },
  ]) {
    expect(() => parseCase({ id: "x", prompt: "q", expect: bad })).toThrow();
  }
});
test("blind candidate findings require exact defect IDs and classified alarms; missing findings stay missing", () => {
  const truth = spec.cases[0].expect;
  const { bundle, unblind } = buildBlindBundles(
    [{ trialKey: "hidden", output: "review" }],
    undefined,
    "",
    1,
    truth,
  );
  expect(bundle.expect).toEqual(truth);
  expect(JSON.stringify(bundle)).not.toContain("hidden");
  const score = { label: "Candidate A", reason: "ok", score: 6 };
  const defects = [
    { id: "x", found: true },
    { id: "y", found: false },
  ];
  const parse = (data: { defects?: Json; falseAlarms?: Json }) =>
    verdict(JSON.stringify([{ ...score, ...data }]), unblind, truth);
  expect(parse({ defects, falseAlarms: [] })).toMatchObject([{ trialKey: "hidden", defects }]);
  for (const invalid of [
    {},
    { defects },
    { defects: [defects[0], defects[0]], falseAlarms: [] },
    { defects: [defects[0], { id: "z", found: true }], falseAlarms: [] },
    { defects: [defects[0], { id: "y", found: "false" }], falseAlarms: [] },
    { defects, falseAlarms: [{ severity: "bad", text: "x" }] },
  ]) {
    expect(() => parse(invalid)).toThrow();
  }
  expect(run("score-only", false, true).grades[0].scores[0].defects).toBeNull();
});
test("arms combine matching runs without trial-key collisions, respect cases, axes and trusted panels", () => {
  const a = run(),
    b = run("second");
  const extra = {
    ...a.grades[0],
    judge: { id: id("j"), model: "untrusted/model" },
    panel: id("untrusted"),
  };
  const q = parseQuestion(
    documentFor([threshold], {
      selector: {
        eval: "demo",
        variants: { axes: { skill: "new" } },
        cases: ["clean", "bug"],
        panel: ["p"],
      },
    }),
  );
  const d = evaluateQuestion(
    q,
    [{ ...a, grades: [...a.grades, extra] }, b, { ...a, spec: { ...spec, eval: id("other") } }],
    catalog,
  );
  expect(d.runs).toEqual([id("r"), id("second")]);
  expect(d.byJudge).toMatchObject([{ score: 8 }]);
  expect(d.byJudge?.[0].grades).toHaveLength(4);
  expect(d.arms).toHaveLength(1);
  expect(d.arms[0]).toMatchObject({
    key: "new",
    n: 4,
    cases: 2,
    reps: 2,
    score: 8,
    defectRecall: 0.5,
    falseAlarmsPerClean: 2,
    costPerTrial: 0.2,
    judgeCostPerTrial: 0.02,
  });
  expect(d.status).toBe("met");
  const one = parseQuestion(
    documentFor([compare], {
      selector: { eval: "demo", panel: "p", cases: ["bug"], variants: ["a", "b"] },
      settle: { minCases: 1, minReps: 1, criteria: [{ ...compare, id: "c", text: "x" }] },
    }),
  );
  expect(summary(evaluateQuestion(one, [a], catalog)).evidence.trials).toBe(2);
});
test("size ranges are inclusive and use snapshot sizes", () => {
  const r = run();
  const cases = spec.cases.map((c) => ({ ...c, size: c.id === "bug" ? 100 : 101 }));
  const selector = {
    eval: "demo",
    cases: "all",
    variants: ["a", "b"],
    panel: "p",
    size: { min: 100, max: 100 },
  };
  const q = parseQuestion(documentFor([compare], { selector }));
  expect(
    summary(evaluateQuestion(q, [{ ...r, spec: { ...spec, cases } }], { ...catalog, cases }))
      .evidence.trials,
  ).toBe(2);
  expect(summary(evaluateQuestion(q, [r], catalog)).evidence.trials).toBe(0);
  expect(() =>
    parseQuestion(
      documentFor([compare], { selector: { ...selector, size: { min: 101, max: 100 } } }),
    ),
  ).toThrow();
  expect(() => parseCase({ id: "zero", prompt: "p", size: -1 })).toThrow();
});
test("retain compares defect identities even at equal recall; mixed and not_met", () => {
  const q = parseQuestion(raw);
  expect(evaluateQuestion(q, [run()], catalog).status).toBe("met");
  const bad = run("r", true);
  const d = evaluateQuestion(q, [bad], catalog);
  expect(d.status).toBe("mixed");
  expect(d.criteria.map((c) => c.result)).toEqual(["not_met", "met", "met"]);
  expect(d.criteria[0].detail).toContain("bug/x");
  const strict = parseQuestion(
    documentFor([retain, { ...compare, margin: 0.5 }, { ...threshold, value: 0 }]),
  );
  expect(evaluateQuestion(strict, [bad], catalog).status).toBe("not_met");
});
test("retired cost tie-break rules are rejected", () => {
  expect(() => parseQuestion(documentFor([rank]))).toThrow();
});
test("missing cases, reps, arms and historical votes are priced separately; absent prices remain unknown", () => {
  const q = parseQuestion(raw);
  const partial = run("first", false, true);
  const d = evaluateQuestion(
    { ...q, settle: { ...q.settle, minCases: 3, minReps: 2 } },
    [partial],
    catalog,
  );
  expect(d.status).toBe("insufficient");
  expect(d.arms[0].defectRecall).toBeNull();
  expect(d.arms[1].falseAlarmsPerClean).toBeNull();
  expect(summary(d).gaps.estUsd).toBeCloseTo(8 * 0.17 + 4 * 0.02);
  const half = { ...partial, trials: partial.trials.filter((t) => t.variantId === "a") };
  expect(
    evaluateQuestion(q, [half], catalog).gaps.some((g) => g.text.includes("Missing arm: none")),
  ).toBe(true);
  expect(summary(evaluateQuestion(q, [], catalog)).gaps.estUsd).toBeNull();
});

test("question API refreshes read-only rule history without owner decisions; grades round trip", async () => {
  const officeDir = mkdtempSync(join(tmpdir(), "questions-")),
    root = join(officeDir, "evals"),
    webDir = join(root, "web");
  const bin = join(officeDir, "fake");
  for (const folder of ["web", "questions", "variants", "panels", "definitions/demo/cases"]) {
    mkdirSync(join(root, folder), { recursive: true });
  }
  const file = join(root, "questions/q.md");

  for (const task of spec.cases) {
    writeFileSync(join(root, `definitions/demo/cases/${task.id}.yaml`), JSON.stringify(task));
  }
  for (const v of spec.variants) {
    writeFileSync(
      join(root, `variants/${v.id}.yaml`),
      JSON.stringify({
        ...v,
        environment: {
          kind: "minimal",
          projectConfig: "disable",
          skills: [],
          mcps: [],
          instructions: [],
        },
      }),
    );
  }
  writeFileSync(join(root, "panels/p.yaml"), "id: p\njudges: [{id: j, model: paid/judge}]");
  writeFileSync(
    bin,
    `#!/usr/bin/env bun
${serveFixture}
process.argv.push("ses_fixture");
${recordUsage}
const prompt=await Bun.stdin.text();
let text="review";
if(prompt.startsWith("Evaluate")){
 const {expect,candidates}=JSON.parse(prompt.split("\\n")[1]);
 if(!prompt.includes("falseAlarms")||candidates.some(c=>c.trialKey))process.exit(1);
 text=JSON.stringify(candidates.map(({label})=>({label,score:7,reason:"ok",defects:(expect.defects??[]).map(({id})=>({id,found:true})),falseAlarms:[]})));
}
console.log(JSON.stringify({type:"text",sessionID:"ses_fixture",part:{text}}));`,
  );
  chmodSync(bin, 0o700);
  seedPrices(
    root,
    "demo",
    spec.variants.map((v) => v.model),
    ["paid/judge"],
  );
  function cli(...args: Array<string>) {
    if (["run", "grade"].includes(args[0]) && !args.includes("--dry-run")) {
      args.push("--budget", "1");
    }
    return fixtureCli(
      [
        process.execPath,
        "--no-env-file",
        "--config=/dev/null",
        join(import.meta.dir, "../src/cli.ts"),
        ...args,
      ],
      {
        cwd: officeDir,
        env: {
          HOME: officeDir,
          PATH: process.env.PATH,
          OFFICE_DIR: officeDir,
          OFFICE_EVALS_OPENCODE_BIN: bin,
        },
      },
    );
  }
  const server = startEvalServer({ officeDir, webDir, basePath: "/e", port: 0 });
  const get = (path: string) =>
    fetch(new URL(`/e/api/${path}`, server.url), { signal: AbortSignal.timeout(2500) });
  try {
    expect(
      cli("run", "demo", "--question", "missing", "--variants", "a", "--dry-run").exitCode,
    ).toBe(1);
    expect(cli("run", "demo", "--variants", "a,b").exitCode).toBe(0);
    const runId = id(listRuns(root)[0]);
    const storage = store(root, runId);
    writeFileSync(file, raw);
    expect(cli("grade", runId, "--panel", "p").exitCode).toBe(0);
    expect(storage.grades().flatMap((g) => g.scores)).toHaveLength(4);
    expect(storage.grades()[0].answered?.answered).toEqual([{ model: "judge", responses: 1 }]);
    const before = readFileSync(storage.path("run.json"), "utf8");
    const list = await (await get("questions")).json();
    expect(list).toMatchObject([{ id: "q", status: "mixed", evidence: { runs: 1, trials: 4 } }]);
    expect(JSON.parse(cli("questions", "--format", "json").stdout.toString())).toEqual(list);
    const detail = object(await (await get("questions/q")).json());
    expect(detail).toMatchObject({
      arms: [
        { defectRecall: 1, falseAlarmsPerClean: 0 },
        { defectRecall: 1, falseAlarmsPerClean: 0 },
      ],
    });
    expect(JSON.parse(cli("questions", "q", "--format", "json").stdout.toString())).toMatchObject(
      detail,
    );
    expect(detail.ruleHistory).toEqual([]);
    const priorRule = {
      version: 1,
      at: "2026-12-01T00:00:00Z",
      status: "insufficient",
      rule: "Prior rule",
      criteria: [{ text: "Prior criterion", result: "insufficient", detail: "Missing" }],
    };
    writeFileSync(
      join(root, "questions/q.history.json"),
      JSON.stringify([{ ...priorRule, decisions: [{ choice: "private" }] }]),
    );
    expect(await (await get("questions/q")).json()).toEqual({
      ...detail,
      ruleHistory: [priorRule],
    });
    expect(cli("questions", "q").stdout.toString()).toContain("Rule 0");
    expect((await get("questions/unknown")).status).toBe(404);
    const gradesDir = storage.path("grades");
    const originals = readdirSync(gradesDir).map((name) => {
      const path = join(gradesDir, name);
      return { path, body: readFileSync(path, "utf8") };
    });
    writeFileSync(
      join(root, "panels/expanded.yaml"),
      "id: expanded\njudges: [{id: alias, model: paid/judge}, {id: peer, model: other/peer}]",
    );
    const pending = () => cli("grade", runId, "--panel", "expanded", "--dry-run").stdout.toString();
    expect(JSON.parse(pending())).toMatchObject([
      { judge: { id: "peer" } },
      { judge: { id: "peer" } },
    ]);
    expect(cli("report", runId, "--panel", "expanded").stdout.toString()).toContain("alias:");
    expect(storage.grades()).toHaveLength(2);
    const previous = storage.grades();
    const amended = {
      ...spec.cases[1],
      expect: { kind: "defects", defects: [{ id: "extra", description: "new key" }] },
    };
    writeFileSync(join(root, "definitions/demo/cases/clean.yaml"), JSON.stringify(amended));
    expect(await (await get("questions/q")).json()).toMatchObject({
      arms: [{ falseAlarmsPerClean: null }, { falseAlarmsPerClean: null }],
    });
    expect(JSON.parse(pending())).toHaveLength(3);
    expect(cli("grade", runId, "--panel", "p").stdout.toString()).toContain("Recorded 1 grades");
    expect(cli("grade", runId, "--panel", "p").stdout.toString()).toContain("Recorded 0 grades");
    const all = storage.grades();
    expect(all).toHaveLength(3);
    for (const old of previous) {
      expect(all).toContainEqual(old);
    }
    expect(JSON.parse(pending())).toHaveLength(2);
    for (const { path, body } of originals) {
      expect(readFileSync(path, "utf8")).toBe(body);
    }
    expect(await (await get("questions/q")).json()).toMatchObject({
      arms: [
        { defectRecall: 1, falseAlarmsPerClean: null },
        { defectRecall: 1, falseAlarmsPerClean: null },
      ],
    });
    const reader = (await get("events")).body!.getReader();
    await reader.read();
    writeFileSync(file, documentFor([retain], { title: "Keep" }));
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("event: questions");
    await reader.cancel();
    expect(await (await get("questions/q")).json()).toMatchObject({
      question: { title: "Keep" },
    });
    expect(readFileSync(storage.path("run.json"), "utf8")).toBe(before);
  } finally {
    await server.stop(true);
    rmSync(officeDir, { recursive: true, force: true });
  }
});

test("coverage separates the current case from the minimum and counts only graded repetitions", () => {
  const q = parseQuestion(
    documentFor([threshold], {
      selector: { eval: "demo", cases: "all", variants: ["a"], panel: "p" },
    }),
  );
  const question = { ...q, settle: { ...q.settle, minCases: 8, minReps: 2 } };
  const cases = spec.cases.filter((c) => c.id === "clean");
  const sample = (name: string) => {
    const data = run(name);
    return { ...data, trials: data.trials.filter((t) => t.caseId === cases[0].id) };
  };
  const first = sample("first");
  const detail = (runs: Array<RunSnapshot>) =>
    evaluateQuestion(question, runs, { ...catalog, cases });
  const d = detail([first]);
  expect(d.targets.coverage).toEqual({
    scope: "Selected: a",
    minimum: "Minimum: 8 distinct cases × 2 repetitions",
    rows: [
      {
        summary: "1/16 graded reviews · 1 case",
        fraction: 1 / 16,
        detail: "0 cases complete · 15 graded reviews left",
      },
    ],
  });
  expect(d.missing).toBe("On current cases: 1 review needed.\nAdd 7 distinct cases.");
  const ungraded = detail([{ ...first, grades: [] }]);
  expect(ungraded.targets.coverage?.rows[0].summary).toContain("0/16 graded reviews");
  expect(ungraded.missing).toContain("1 review · 1 judge vote needed.");
  const repeated = detail([first, sample("second"), sample("third")]);
  expect(repeated.targets.coverage?.rows[0]).toMatchObject({
    fraction: 2 / 16,
    detail: "1 case complete · 14 graded reviews left",
  });
  expect(repeated.status).toBe("insufficient");
  expect(repeated.missing).toBe("Add 7 distinct cases.");
  const ten = Array.from({ length: 10 }, (_, i) => ({ ...cases[0], id: id("clean-" + i) }));
  const extra = evaluateQuestion(
    question,
    ["one", "two"].map((name) => run(name, false, false, ten)),
    { ...catalog, cases: ten },
  );
  expect(extra.targets.coverage?.rows[0]).toEqual({
    summary: "16/16 graded reviews · 10 cases",
    fraction: 1,
    detail: "10 cases complete · 0 graded reviews left",
  });
});

test("score comparisons show the directional goal only with both scored setups", () => {
  const question = parseQuestion(documentFor([{ ...compare, margin: 0.5 }]));
  const result = evaluateQuestion(question, [run()], catalog);
  expect(result.targets.scoreGoal).toBe("Score goal: new > none + 0.5");
  expect(evaluateQuestion(question, [], catalog).targets.scoreGoal).toBeUndefined();
  expect(evaluateQuestion(parseQuestion(raw), [run()], catalog).targets.scoreGoal).toBeUndefined();
});

test("criteria require paired case and rep minima before reporting a verdict", () => {
  const q = parseQuestion(raw);
  const two = { ...q, settle: { ...q.settle, minReps: 2 } };
  const first = run(),
    second = run("second", true);
  const early = evaluateQuestion(two, [first], catalog);
  expect(early.status).toBe("insufficient");
  expect(early.criteria[1]).toMatchObject({ result: "insufficient", leaning: "toward_met" });
  expect(early.criteria[1].detail).toContain("new 8.000 vs none 7.500");
  const unbalanced = {
    ...second,
    trials: second.trials.filter((t) => t.caseId === "bug" || t.variantId === "a"),
  };
  const uneven = evaluateQuestion(two, [first, unbalanced], catalog);
  expect(uneven.criteria[1].result).toBe("insufficient");
  expect(
    uneven.targets.coverage?.rows.some(
      (r) =>
        r.summary.includes("3/4 matched reps") &&
        r.fraction === 0.75 &&
        r.detail.includes("1 matched rep left"),
    ),
  ).toBe(true);
  expect(evaluateQuestion(two, [first, second], catalog).criteria[1].result).toBe("met");
  const more = { ...q, settle: { ...q.settle, minCases: 3 } };
  expect(evaluateQuestion(more, [second], catalog).criteria[0]).toMatchObject({
    result: "insufficient",
    leaning: "toward_not_met",
  });
  expect(evaluateQuestion(more, [], catalog).criteria[0]).not.toHaveProperty("leaning");
});
test("model labels preserve the model version and effort without exposing provider paths", () => {
  expect(modelName("openai/gpt-6.2-sol#medium")).toBe("Sol 6.2 · medium");
  expect(modelName("claude-agent/opus#medium")).toBe("Opus · medium");
  const data = run();
  const variants = spec.variants.map((v) => ({
    ...v,
    model: "openai/gpt-6.3-astra#medium",
    axes: { model: id("astra") },
  }));
  const q = parseQuestion(documentFor([threshold], { compare: { by: "model" } }));
  expect(
    evaluateQuestion(q, [{ ...data, spec: { ...spec, variants } }], catalog).arms[0].displayName,
  ).toBe("Astra 6.3 · medium");
});

test("confidence resamples the same cases on both sides, caps coverage and ignores unmatched cells", () => {
  const q = parseQuestion(documentFor([compare]));
  const r = run();
  for (const [i, g] of r.grades.entries()) {
    for (const score of g.scores) {
      score.score -= i * 7;
    }
  }
  const full = evaluateQuestion(q, [r], catalog);
  expect(full.criteria[0].confidence).toEqual({ value: 100, stability: 100, coverage: 100 });
  const larger = { ...q, settle: { ...q.settle, minCases: 4, minReps: 2 } };
  const capped = evaluateQuestion(larger, [r], catalog);
  expect(capped.confidence).toMatchObject({
    value: 25,
    limitedBy: { criterionId: "c0", factor: "coverage" },
  });
  expect(capped.criteria[0]).toMatchObject({ result: "insufficient", leaning: "toward_met" });
  const trials = r.trials.filter((t) => t.caseId === "bug" || t.variantId === "a");
  expect(evaluateQuestion(q, [{ ...r, trials }], catalog).criteria[0].confidence.coverage).toBe(50);
});
test("stability responds to rep and vote disagreement deterministically", () => {
  const q = parseQuestion(documentFor([compare]));
  const first = run(),
    second = run("other");
  for (const g of second.grades) {
    for (const score of g.scores) {
      score.score = score.score === 8 ? 7 : 7.5;
    }
  }
  const peer = { id: id("peer"), model: "other/peer" };
  const votes = {
    ...first,
    grades: [...first.grades, ...second.grades.map((g) => ({ ...g, judge: peer }))],
  };
  const paired = { ...catalog, panels: [{ id: id("p"), judges: [peer, first.grades[0].judge] }] };
  for (const runs of [[first, second], [votes]]) {
    const d = evaluateQuestion(q, runs, paired);
    expect(d.confidence).toEqual(evaluateQuestion(q, runs, paired).confidence);
    expect(d.confidence.limitedBy.factor).toBe("stability");
    expect(d.confidence.value).toBeGreaterThan(40);
    expect(d.confidence.value).toBeLessThan(90);
  }
});
test("the lowest criterion limits confidence and absent findings have a reason", () => {
  const q = parseQuestion(documentFor([compare, retain]));
  const d = evaluateQuestion(q, [run("unstructured", false, true)], catalog);
  expect(d.criteria[0].confidence.value).toBe(100);
  expect(d.criteria[1].confidence.reason).toBeTruthy();
  expect(d.confidence).toMatchObject({
    value: 0,
    limitedBy: { criterionId: "c1", factor: "stability" },
  });
  expect(evaluateQuestion(q, [], catalog).confidence.value).toBe(0);
});
test("stored votes require identity, versions and reasons for missing evidence", () => {
  const g = run().grades[0];
  for (const field of ["status", "answerKeyVersion", "promptVersion", "draw", "createdAt"]) {
    expect(() => parseGrade({ ...g, [field]: undefined })).toThrow();
  }
  expect(() => parseGrade({ ...g, metrics: null })).toThrow();
  expect(() => parseGrade({ ...g, scores: [{ ...g.scores[0], voteId: undefined }] })).toThrow();
  expect(() =>
    parseGrade({ ...g, scores: [{ ...g.scores[0], defects: null, falseAlarms: null }] }),
  ).toThrow();
});
test("answer key amendments keep provenance outside the blind prompt and preserve prior keys", () => {
  const original = spec.cases[0];
  const amendment = {
    id: "z",
    description: "missing install step",
    addedAfter: "prior",
    reason: "incomplete",
    evidence: "later fix",
  };
  const revised = parseCase({
    ...original,
    expect: {
      kind: "defects",
      defects: [...(original.expect?.kind === "defects" ? original.expect.defects : []), amendment],
    },
  });
  expect(revised.expect).toMatchObject({ defects: [{ id: "x" }, { id: "y" }, amendment] });
  const { bundle } = buildBlindBundles([], undefined, "", 1, revised.expect);
  expect(JSON.stringify(bundle)).toContain("missing install step");
  expect(JSON.stringify(bundle)).not.toContain("prior");
  expect(JSON.stringify(bundle)).not.toContain("later fix");
  expect(
    evaluateQuestion(parseQuestion(raw), [run()], { ...catalog, cases: [revised, spec.cases[1]] })
      .arms[0].defectRecall,
  ).toBeNull();
  expect(() =>
    parseCase({
      ...original,
      expect: { kind: "defects", defects: [{ ...amendment, evidence: undefined }] },
    }),
  ).toThrow();
});

test("summary and detail agree on unanimous, mixed, absent and negative question direction", () => {
  const q = parseQuestion(raw);
  const early = { ...q, settle: { ...q.settle, minReps: 2 } };
  for (const [runs, expected] of [
    [[], null],
    [[run()], "toward_met"],
    [[run("second", true)], "mixed"],
  ] as const) {
    const d = evaluateQuestion(early, runs, catalog);
    expect(d.leaning).toBe(expected);
    expect(summary(d).leaning).toBe(expected);
  }
  const negative = { ...early, settle: { ...early.settle, criteria: [q.settle.criteria[0]] } };
  expect(evaluateQuestion(negative, [run("second", true)], catalog).leaning).toBe("toward_not_met");
  expect(evaluateQuestion(q, [run()], catalog).leaning).toBeNull();
});

test("recall saturation needs complete unanimous votes, independent of score spread, and suppresses rep requests", () => {
  const r = run();
  const q = parseQuestion(raw);
  const two = { ...q, settle: { ...q.settle, minReps: 2 } };
  for (const vote of r.grades[0].scores) {
    for (const defect of vote.defects ?? []) {
      defect.found = true;
    }
  }
  const vote = r.grades[0].scores[0];
  vote.score = 2;
  expect(audit([r]).cases[0].flags).toContain("saturated_defect_recall");
  expect(audit([r]).cases[0].flags).not.toContain("saturated");
  expect(audit([r]).cases[1].flags).not.toContain("saturated_defect_recall");
  const result = evaluateQuestion(two, [r], catalog);
  expect(result.status).toBe("insufficient");
  expect(result.gaps.map((g) => g.text)).toContain("new: add 1 trial to reach 2 per case.");
  expect(audit([{ ...r, trials: r.trials.slice(0, 1) }]).cases[0].flags).not.toContain(
    "saturated_defect_recall",
  );
  if (vote.defects) {
    vote.defects[0].found = false;
  }
  expect(audit([r]).cases[0].flags).not.toContain("saturated_defect_recall");
  expect(audit([run("old", false, true)]).cases[0].flags).not.toContain("saturated_defect_recall");
});

test("acceptable findings have distinct ids, stay neutral, and never reveal relabel provenance", () => {
  const item = { id: id("diagnostic"), description: "extra fetch", why: "outside lock" };
  const defect = {
    id: "lock",
    description: "no recovery",
    evidence: "secret source",
    evidenceKind: "source-verified-consensus",
    confidence: "medium",
    relabeledAfter: "prior-run",
    reason: "private reason",
  };
  const key = { kind: "defects", defects: [defect], acceptable: [item] };
  const task = parseCase({ id: "test", prompt: "review", expect: key });
  const { bundle, unblind } = buildBlindBundles(
    [{ trialKey: "private", output: "review" }],
    undefined,
    "",
    1,
    task.expect,
  );
  expect(bundle.expect).toEqual({
    kind: "defects",
    defects: [{ id: id("lock"), description: "no recovery" }],
    acceptable: [item],
  });
  const answer = {
    label: "Candidate A",
    score: 8,
    reason: "ok",
    defects: [{ id: "lock", found: false }],
    falseAlarms: [],
  };
  const parse = (ids?: Array<string>) =>
    verdict(JSON.stringify([{ ...answer, acceptable: ids }]), unblind, task.expect);
  expect(parse(["diagnostic"])[0]).toMatchObject({
    acceptable: ["diagnostic"],
    falseAlarms: [],
    defects: [{ id: "lock", found: false }],
  });
  expect(() => parse()).toThrow();
  expect(() => parse(["lock"])).toThrow();
  expect(() => parse(["diagnostic", "diagnostic"])).toThrow();
  expect(() =>
    parseCase({ ...task, expect: { ...key, acceptable: [{ ...item, id: "lock" }] } }),
  ).toThrow();
  const clean = parseCase({ ...task, expect: { kind: "clean", acceptable: [item] } });
  expect(
    verdict(
      JSON.stringify([{ ...answer, defects: [], acceptable: ["diagnostic"] }]),
      unblind,
      clean.expect,
    )[0].falseAlarms,
  ).toEqual([]);
  const first = run();
  const before = evaluateQuestion(parseQuestion(raw), [first], catalog);
  for (const grade of first.grades) {
    for (const score of grade.scores) {
      score.acceptable = [id("diagnostic")];
    }
  }
  expect(evaluateQuestion(parseQuestion(raw), [first], catalog)).toEqual(before);
});

test("explicit grade keys: provenance is neutral but acceptable findings change the version", () => {
  const q = parseQuestion(raw);
  const prior = run();
  const current = {
    ...catalog,
    cases: [
      spec.cases[0],
      parseCase({
        ...spec.cases[1],
        expect: {
          kind: "clean",
          acceptable: [{ id: "valid", description: "issue", why: "reasonable" }],
        },
      }),
    ],
  };
  const old = evaluateQuestion(q, [prior], current);
  expect(old.arms[0].falseAlarmsPerClean).toBeNull();
  expect(old.arms[0].defectRecall).toBe(0.5);
  expect(answerKeyVersion({ kind: "clean", provisional: true })).toBe(
    answerKeyVersion({ kind: "clean" }),
  );
  const updated = {
    ...prior.grades[1],
    answerKeyVersion: answerKeyVersion(current.cases[1].expect),
  };
  updated.packetDigest = packetDigest(current.cases[1], updated.unblind, new Map(), updated);
  const matching = evaluateQuestion(q, [{ ...prior, grades: [...prior.grades, updated] }], current);
  expect(matching.arms[0].falseAlarmsPerClean).toBe(2);
  expect(matching.arms[0].judgeCostPerTrial).toBeCloseTo(0.02);
});

const kindSlice = (changeKind: string) =>
  parseQuestion(
    documentFor([threshold], {
      selector: { eval: "demo", cases: "all", variants: ["a", "b"], panel: "p", changeKind },
    }),
  );

test("changeKind selects matching clean controls for alarm rates and preserves explicit snapshot kinds", () => {
  const original = run();
  const cases = spec.cases.map((c) =>
    parseCase({ ...c, changeKind: c.id === "clean" ? "tests" : "production" }),
  );
  const current = { ...catalog, cases };
  const r = { ...original, spec: { ...spec, cases } };
  const testSlice = evaluateQuestion(kindSlice("tests"), [r], current);
  expect(testSlice.arms[0]).toMatchObject({ n: 1, falseAlarmsPerClean: 2 });
  expect(
    evaluateQuestion(kindSlice("production"), [r], current).arms[0].falseAlarmsPerClean,
  ).toBeNull();
  expect(evaluateQuestion(kindSlice("docs"), [r], current).arms).toHaveLength(0);
  const docs = cases.map((c) => ({ ...c, changeKind: "docs" as const }));
  expect(
    evaluateQuestion(kindSlice("docs"), [{ ...r, spec: { ...spec, cases: docs } }], current).arms[0]
      .n,
  ).toBe(2);
  expect(evaluateQuestion(kindSlice("tests"), [original], catalog).arms).toHaveLength(0);
  expect(() => kindSlice("unknown")).toThrow();
  expect(() => parseCase({ id: "x", prompt: "p", changeKind: "other" })).toThrow();
});

test("every panel judge counts whatever its family; an old judgePolicy changes nothing", () => {
  const q = parseQuestion(documentFor([compare]));
  for (const judgePolicy of ["cross-family", "all"]) {
    expect(parseQuestion(documentFor([compare], { judgePolicy }))).toEqual(q);
  }
  const r = run();
  const neutral = r.grades.map((g) => ({
    ...g,
    judge: { id: id("other"), model: "neutral/judge" },
  }));
  const specClaude = {
    ...spec,
    variants: spec.variants.map((v) => ({ ...v, model: "claude-agent/opus#medium" })),
  };
  const self = r.grades
    .filter((g) => g.status === "completed")
    .map((g) => ({
      ...g,
      status: "completed" as const,
      judge: { id: id("self"), model: "anthropic/other" },
      scores: g.scores.map((s) => ({
        ...s,
        score: 1,
        defects: s.defects?.map((d) => ({ ...d, found: false })) ?? [],
        falseAlarms: [],
      })),
    }));
  const data = { ...r, spec: specClaude, grades: [...neutral, ...self] };
  const panels = [{ id: id("p"), judges: [self[0].judge, neutral[0].judge] }];
  const all = evaluateQuestion(q, [data], { ...catalog, panels });
  expect(all.arms[0]).toMatchObject({
    eligibleVotes: 4,
    score: 4.5,
    defectRecall: 0.25,
    falseAlarmsPerClean: 1,
  });
  const repeats = neutral
    .filter((g) => g.status === "completed")
    .map((g) => ({
      ...g,
      status: "completed" as const,
      panel: id("old"),
      draw: 2,
      scores: g.scores.map((score) => ({
        ...score,
        score: 4,
        falseAlarms: [],
        defects: score.defects?.map((d) => ({ ...d, found: false })) ?? [],
      })),
    }));
  const averaged = evaluateQuestion(q, [{ ...data, grades: [...data.grades, ...repeats] }], {
    ...catalog,
    panels,
  });
  expect(averaged.arms[0]).toMatchObject({
    eligibleVotes: 4,
    score: 3.5,
    defectRecall: 0.125,
    falseAlarmsPerClean: 0.5,
  });
  const other = { ...neutral[0], panel: id("extra") };
  const multi = parseQuestion(
    documentFor([compare], {
      selector: { eval: "demo", cases: "all", variants: ["a", "b"], panel: ["p", "extra"] },
    }),
  );
  expect(
    evaluateQuestion(multi, [{ ...data, grades: [...data.grades, other] }], {
      ...catalog,
      panels: [...panels, { id: id("extra"), judges: [other.judge] }],
    }).arms[0].eligibleVotes,
  ).toBe(4);
});
test("an extra judge's saved scores count without being required or standing in for a required judge", () => {
  const q = parseQuestion(documentFor([compare]));
  const r = run();
  const [{ judge }] = r.grades;
  const extra = { id: id("extra"), model: "other/judge" };
  const saved = r.grades.slice(0, 1).map((g) => ({ ...g, judge: extra }));
  const evaluate = (grades: typeof r.grades, alsoCount?: Array<typeof extra>) =>
    evaluateQuestion(q, [{ ...r, grades }], {
      ...catalog,
      panels: [{ id: id("p"), judges: [judge], alsoCount }],
    });
  const complete = evaluate([...r.grades, ...saved], [extra]);
  expect(complete).toMatchObject({ status: "met", gaps: [], criteria: [{ result: "met" }] });
  expect(complete.arms[0].eligibleVotes).toBe(3);
  expect(complete.byJudge?.map((j) => j.grades.length)).toEqual([4, 2]);
  expect(evaluate([...r.grades, ...saved]).arms[0].eligibleVotes).toBe(2);
  const only = evaluate(saved, [extra]);
  expect(only.arms[0]).toMatchObject({ eligibleVotes: 1, score: 8 });
  expect(only).toMatchObject({ status: "insufficient", gapCounts: { judgeVotes: 4 } });
  expect(only.criteria[0].result).toBe("insufficient");
});

test("routine review quality survives partial and expensive pricing", () => {
  for (const measure of [
    "total_cost",
    "cost_per_trial",
    "judge_cost_per_trial",
    "wall_ms_per_trial",
  ]) {
    for (const rule of [threshold, compare]) {
      expect(() => parseQuestion(documentFor([{ ...rule, measure }]))).toThrow();
    }
  }
  const q = parseQuestion(
    documentFor([threshold, { ...threshold, measure: "defect_recall", op: "gte", value: 0.5 }], {
      ruleVersion: 2,
      selector: { eval: "demo", cases: "all", variants: ["a"], panel: "p" },
      measures: ["total_cost", "wall_ms_per_trial", "defect_recall", "important_false_alarms"],
    }),
  );
  const r = run();
  for (const t of r.trials) {
    if (t.outcome.status === "completed") {
      t.outcome.metrics = { ...metrics(10), partial: true };
    }
  }
  const d = evaluateQuestion(q, [r], catalog);
  expect(d.status).toBe("met");
  expect(d.arms[0]).toMatchObject({ partial: true, costPerTrial: 10, usageWindowShare: null });
  expect(d.criteria[1]).toMatchObject({
    target: { label: "Bugs caught", goal: "at least 50%", shortGoal: "Goal ≥50%", observed: "50%" },
  });
  const early = evaluateQuestion(q, [{ ...r, grades: [] }], catalog);
  expect(early.gapCounts).toEqual({ reviews: 0, judgeVotes: 2, cleanConfirmations: 0 });
  expect(summary(early).verdict).toEqual({
    result: "insufficient",
    status: "Too early",
    lean: "No lean",
  });
  expect(early.arms[0].measureRows?.[0]).toMatchObject({
    value: null,
    n: 0,
    unavailable: "No scored defect reviews",
  });
});

test("all-judge questions ignore empty rows, stale revisions and duplicate draws", () => {
  const q = parseQuestion(documentFor([compare]));
  const r = run();
  const [first, second] = r.grades;
  const partial = evaluateQuestion(
    q,
    [
      {
        ...r,
        grades: [
          first,
          first,
          { ...second, processRef: "other" },
          { ...second, promptVersion: "old" },
          { ...second, metrics: { ...metrics(1), toolCalls: 1 } },
        ],
      },
    ],
    catalog,
  );
  expect(partial.criteria[0]).toMatchObject({
    result: "insufficient",
    confidence: { coverage: 50, stability: 100 },
  });
  expect(partial.arms[0].eligibleVotes).toBe(1);
  const changed = {
    ...catalog,
    cases: catalog.cases.map((c) => ({ ...c, source: "different commit" })),
  };
  expect(evaluateQuestion(q, [r], changed).confidence.value).toBe(0);
});

test("a case prompt change blocks zero-retirement decisions, backfills and finish", () => {
  const root = mkdtempSync(join(tmpdir(), "eligibility-"));
  try {
    const r = run();
    const storage = store(root, r.runId);
    storage.create(r.spec);
    for (const t of r.trials) {
      storage.saveTrial(t, []);
    }
    for (const g of r.grades) {
      storage.saveGrade(g);
    }
    for (const folder of ["definitions/demo/cases", "questions", "variants", "panels"]) {
      mkdirSync(join(root, folder), { recursive: true });
    }
    for (const c of spec.cases) {
      writeFileSync(join(root, "definitions/demo/cases", c.id + ".yaml"), JSON.stringify(c));
    }
    for (const v of spec.variants) {
      writeFileSync(join(root, "variants", v.id + ".yaml"), JSON.stringify(v));
    }
    writeFileSync(join(root, "panels/p.yaml"), JSON.stringify(catalog.panels[0]));
    writeFileSync(join(root, "questions/q.md"), raw);
    function send(action: string, input: unknown) {
      const path = join(root, "input");
      writeFileSync(path, JSON.stringify(input));
      return auditCommand(root, action, "trial", path, "json");
    }
    const header = {
      id: "trial",
      date: "2026-01-01",
      scope: "All",
      manifest: { branch: "main", commit: "abcdef1" },
      participants: ["auditor", "checker", "challenger"].map((role) => ({
        role,
        id: role,
        model: `example/${role}#high`,
        tokens: 1,
        usd: 1,
      })),
      baseline: null,
    };
    expect(() =>
      send("create", { ...header, manifest: { ...header.manifest, questions: [] } }),
    ).toThrow("Unexpected field");
    send("create", header);
    expect(readAudits(root)[0].manifest.ordinary).toBe(4);
    send("propose", {
      id: "A",
      kind: "fix",
      area: "cases",
      title: "Correction",
      summary: "Case update",
      raisedBy: ["auditor"],
      citations: [{ kind: "case", id: "demo" }],
      evidence: [],
      check: "verified",
      challenger: "Limit scope",
      retirement: { votes: 0, reviews: 0 },
    });
    const change = { data: "case", commits: [], claim: "Fewer errors" };
    const apply = (action: string, fields: typeof change & { date?: string }) =>
      send(action, { id: "A", disposition: { status: "applied", reason: "Fix", change: fields } });
    const file = join(root, "definitions/demo/cases/clean.yaml");
    const original = readFileSync(file, "utf8");
    const alter = () =>
      writeFileSync(file, JSON.stringify({ ...spec.cases[1], prompt: "different" }));
    alter();
    expect(() => apply("decide", change)).toThrow("2 votes and 2 reviews no longer count");
    expect(() => apply("backfill", { ...change, date: "2026-01-31" })).toThrow(
      "2 votes and 2 reviews no longer count",
    );
    writeFileSync(file, original);
    apply("decide", change);
    alter();
    expect(() => send("finish", { outcome: "Done" })).toThrow(
      "2 votes and 2 reviews no longer count",
    );
    expect(readAudits(root)[0].outcome).toBeNull();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function routineSample(cleanOnly: boolean) {
  const q = parseQuestion(
    documentFor([threshold, { ...threshold, measure: "defect_recall", op: "gte", value: 0.5 }], {
      selector: { eval: "demo", cases: "all", variants: ["a"], panel: "p" },
      measures: ["important_false_alarms", "defect_recall"],
    }),
  );
  const r = run();
  const other = { id: id("j2"), model: "other/judge" };
  const panel = { ...catalog.panels[0], judges: [...catalog.panels[0].judges, other] };
  const extra = run().grades;
  for (const grade of extra) {
    grade.judge = other;
    for (const score of grade.scores) {
      for (const defect of score.defects ?? []) {
        defect.found = false;
      }
    }
  }
  return evaluateQuestion(
    q,
    [
      {
        ...r,
        grades: [...r.grades, ...extra].filter(
          (g) => !cleanOnly || g.scores[0].trialKey.startsWith("clean"),
        ),
      },
    ],
    { ...catalog, panels: [panel] },
  );
}
test("two clean grades on one review cannot supply an overall lean without recall", () => {
  const d = routineSample(true);
  expect(d.leaning).toBeNull();
  expect(summary(d).state).toBe("Too early · no overall lean");
  expect(d.criteria).toMatchObject([
    { target: { status: "Provisionally within target", sample: "1 review · 2 grades" } },
    { target: { status: "Unscored", n: 0 } },
  ]);
  expect(d.headline).not.toContain("targets met");
});
test("split judges on one of two defects show 25% in both target and numbers", () => {
  const d = routineSample(false);
  expect(d.criteria[1]).toMatchObject({ target: { observed: "25%", n: 4 } });
  expect(d.arms[0].measureRows?.[0]).toMatchObject({
    label: "Bugs caught",
    value: 0.25,
    n: 4,
    denominator: "defect calls",
  });
  expect(d.arms[0].measures?.defectRecall).toBe(0);
});

test("partial reviewer and judging prices use separate samples and split bundled requests", () => {
  const q = parseQuestion(
    documentFor([threshold], {
      selector: { eval: "demo", cases: "all", variants: ["a"], panel: "p" },
    }),
  );
  const r = run();
  for (const g of r.grades) {
    if (g.status === "completed") {
      g.metrics = { ...metrics(0.046), partial: true };
      g.wallMs = 500;
    }
  }
  const report = evaluateQuestion(q, [r], catalog).arms[0];
  expect(report.measureRows?.slice(-3)).toMatchObject([
    { label: "Review cost", value: 0.2, n: 2 },
    { label: "Judging time", value: 250, n: 2 },
    { label: "Judging cost", value: 0.023, billing: report.judgeBilling, n: 2, partial: true },
  ]);
  expect(
    evaluateQuestion(q, [{ ...r, grades: [] }], catalog).arms[0].measureRows?.at(-1),
  ).toMatchObject({ n: 0, value: null, unavailable: "No recorded judging price" });
});

test("reverse links use selected rows, distinguish eligible grades and omit calibration", () => {
  const q = parseQuestion(raw);
  const current = run();
  const unrelated = run("other");
  const d = evaluateQuestion(q, [current, unrelated], catalog);
  const stale = evaluateQuestion(
    { ...q, id: id("ungraded") },
    [{ ...current, grades: [] }],
    catalog,
  );
  expect(runQuestions(current.runId, [d, stale, { ...d, role: "judge" }])).toEqual([
    { id: q.id, title: q.title, reviews: 4, eligibleGrades: 4, pairVotes: null },
    { id: id("ungraded"), title: q.title, reviews: 4, eligibleGrades: 0, pairVotes: null },
  ]);
  expect(runQuestions(id("absent"), [d])).toEqual([]);
});

test("an answer says when Claude's cache writes were priced for an assumed hour", () => {
  const costNotes = (model: string) => {
    const r = run();
    for (const t of r.trials) {
      const saved = metrics(0.5);
      const [used] = saved.byModel;
      t.outcome.metrics = parseMetrics({
        ...saved,
        reportedCost: 0,
        estimatedCost: 0.5,
        byModel: [
          {
            ...used,
            model,
            reportedCost: 0,
            estimatedCost: 0.5,
            tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 100_000 },
          },
        ],
      });
    }
    return evaluateQuestion(parseQuestion(raw), [r], catalog).costNotes;
  };
  expect(costNotes("claude-agent/opus")).toEqual([cacheNote]);
  expect(costNotes("paid/model")).toEqual([]);
});
