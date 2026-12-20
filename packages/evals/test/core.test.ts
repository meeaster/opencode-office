import { safeJson } from "../src/adapters/redaction.ts";
import { parseGrade } from "../src/core/parse.ts";
import { sha256, packetDigest, reviewDigest } from "../src/core/identity.ts";
import { expect, test } from "bun:test";
import { id, parseCase, parsePanel, parseVariant, InputError, yaml } from "../src/core/parse.ts";
import { planMatrix, trialKey } from "../src/core/matrix.ts";
import {
  answerKeyVersion,
  shuffleSeed,
  buildBlindBundles,
  gradeKey,
  planGrades,
  promptVersion,
} from "../src/core/blind.ts";
import { summarizeSessionTree } from "../src/core/metrics.ts";
import { aggregateRun, formatJsonReport, formatMarkdownReport } from "../src/core/report.ts";
import { verdict } from "../src/adapters/judges.ts";

const task = yaml("id: first\nprompt: Fix it", parseCase);
const variant = yaml(
  '{"id":"plain","model":"test/model","environment":{"kind":"personal"}}',
  parseVariant,
);
test("YAML and JSON normalize optional collections, reject malformed or ambiguous inputs", () => {
  expect(task.workspace).toEqual([]);
  for (const x of [
    { ...task, id: "../bad" },
    { ...task, packets: [{ from: "f", to: "../out" }] },
    { ...task, checks: [{ id: "x", command: "true", timeoutSeconds: -1 }] },
    { ...task, rubric: { criteria: [] } },
  ]) {
    expect(() => parseCase(x)).toThrow(InputError);
  }
  for (const environment of [
    { kind: "personal", skills: [] },
    { kind: "minimal", projectConfig: "inherit" },
    { kind: "minimal", projectConfig: "off", skills: [], instructions: [], mcps: [] },
  ]) {
    expect(() => parseVariant({ ...variant, environment })).toThrow(InputError);
  }
  const judge = { id: "one", model: "test/m" };
  expect(() => parsePanel({ id: "p", judges: [judge, judge] })).toThrow("Duplicate");
  expect(() => yaml("id: [", parseCase)).toThrow(InputError);
});
test("matrix resumes terminal attempts and selects a single axis", () => {
  const variants = [variant, { id: id("second") }];
  const cells = planMatrix([task], variants, 2, []);
  expect(cells.map(trialKey)).toEqual([
    "first__plain__rep-1",
    "first__second__rep-1",
    "first__plain__rep-2",
    "first__second__rep-2",
  ]);
  expect(planMatrix([task], variants, 2, [cells[0]], { variantId: variant.id })).toEqual([
    cells[2],
  ]);
  expect(planMatrix([task], variants, 2, [], { caseId: id("other") })).toEqual([]);
});
test("blind labels stay separate, repeat with a seed and invert exact judge coverage", () => {
  const trials = Array.from({ length: 27 }, (_, i) => ({
    trialKey: `secret${i}`,
    output: `answer${i}`,
  }));
  const a = buildBlindBundles(trials, undefined, "guide", 10);
  expect(a).toEqual(buildBlindBundles([...trials].reverse(), undefined, "guide", 10));
  expect(a.unblind).not.toEqual(buildBlindBundles(trials, undefined, "guide", 11).unblind);
  expect(JSON.stringify(a.bundle)).not.toContain("secret");
  expect(a.unblind["Candidate AA"]).toBeDefined();
  const scores = a.bundle.candidates.map(({ label }) => ({ label, score: 9, reason: "works" }));
  expect(verdict(JSON.stringify(scores), a.unblind)[0].trialKey).toBe(a.unblind["Candidate A"]);
  scores[0] = scores[1];
  expect(() => verdict(JSON.stringify(scores), a.unblind)).toThrow();
});
test("tree counts each session once, prices reasoning as output, flags unknown prices", () => {
  const row = {
    session: "a",
    model: "p/m",
    tokens: { input: 100, output: 50, reasoning: 5, cacheRead: 10, cacheWrite: 0 },
    toolCalls: 2,
    errors: 1,
  };
  const tree = summarizeSessionTree([row, { ...row, cost: 1 }, { ...row, session: "b", cost: 2 }], {
    "p/m": { input: 2, output: 4, cacheRead: 1 },
  });
  expect(tree).toMatchObject({
    subagents: 1,
    reportedCost: 3,
    toolCalls: 6,
    errors: 3,
    partial: false,
    tokens: { input: 300 },
  });
  expect(tree.estimatedCost).toBeCloseTo(430 / 1e6, 8);
  expect(summarizeSessionTree([row], {}).partial).toBe(true);
  expect(summarizeSessionTree([], {}).partial).toBe(true);
});
test("report distinguishes timeouts and failures and includes counts and variance", () => {
  const [one, two] = planMatrix([task], [variant], 2, []);
  const report = aggregateRun({
    spec: { cases: [task] },
    trials: [
      { ...one, outcome: { status: "timed_out", wallMs: 1000 } },
      { ...two, outcome: { status: "failed", wallMs: 20, reason: "process_exit", exitCode: 2 } },
    ],
    checks: [],
    grades: [],
  });
  expect(report.variants[0]).toMatchObject({
    failed: 1,
    timedOut: 1,
    partial: true,
    scoresByPanel: [],
    wallMs: { mean: 510, min: 20, max: 1000 },
  });
  expect(JSON.parse(formatJsonReport(report))).toEqual(report);
  expect(formatMarkdownReport(report)).toContain("plain | 0/2");
});

test("panel filtering separates votes and leaves the trial denominator unchanged", () => {
  const [cell] = planMatrix([task], [variant], 1, []);
  const trials = [
    {
      ...cell,
      outcome: {
        status: "completed" as const,
        sessionId: "test",
        outputPath: "out",
        metrics: summarizeSessionTree([], {}),
        wallMs: 1,
      },
    },
  ];
  const vote = (panel: string, judge: string, score: number) => ({
    status: "completed" as const,
    draw: panel === "first" ? 1 : 2,
    promptVersion: promptVersion(task.rubric),
    answerKeyVersion: answerKeyVersion(undefined),
    sessionId: null,
    wallMs: null,
    metrics: null,
    missingReason: "Not recorded",
    panel: id(panel),
    judge: { id: id(judge), model: `test/${judge}` },
    seed: 1,
    processRef: sha256(""),
    packetDigest: packetDigest(task, { "Candidate A": trialKey(cell) }, new Map(), {
      processRef: sha256(""),
      promptVersion: promptVersion(task.rubric),
      answerKeyVersion: answerKeyVersion(task.expect),
    }),
    unblind: { "Candidate A": trialKey(cell) },
    scores: [
      {
        defects: null,
        falseAlarms: null,
        missingReason: "Score only",
        voteId: crypto.randomUUID(),
        trialKey: trialKey(cell),
        score,
        reason: "evidence",
      },
    ],
  });
  const grades = [vote("first", "j", 10), vote("second", "j", 2), vote("second", "k", 4)];
  const report = aggregateRun({ trials, checks: [], grades, spec: { cases: [task] } });
  expect(report.variants[0].scoresByPanel.map((p) => p.score?.mean)).toEqual([6, 5]);
  expect(formatMarkdownReport(report)).toContain("## Panel: first");
  expect(formatMarkdownReport(report)).toContain("## Panel: second");
  const filtered = aggregateRun(
    { trials, checks: [], grades, spec: { cases: [task] } },
    id("second"),
  );
  expect(filtered.variants[0]).toMatchObject({
    attempts: 1,
    scoresByPanel: [{ score: { mean: 5, n: 2 } }],
  });
  expect(formatMarkdownReport(filtered)).toContain("j: 6.00, k: 4.00");
  expect(JSON.parse(formatJsonReport(filtered))).toMatchObject({
    panels: ["second"],
    grades,
  });
  expect(() =>
    aggregateRun({ trials, checks: [], grades, spec: { cases: [task] } }, id("missing")),
  ).toThrow("No grades");
});

test("grade identity ignores names but binds the judge, ordered candidates, process, prompt and key", () => {
  const judges = [{ id: id("j"), model: "provider/model#high" }];
  const panel = { id: id("panel"), judges };
  const candidates = [
    { trialKey: "one", output: "first" },
    { trialKey: "two", output: "second" },
  ];
  const rubric = { criteria: ["accurate"] };
  const input = { ...task, rubric, expect: { kind: "clean" as const } };
  const [{ plan }] = [...planGrades(candidates, input, panel, "reference", 1, [])];
  const key = gradeKey(plan);
  const done = {
    ...plan,
    status: "completed" as const,
    sessionId: "s",
    wallMs: 10,
    metrics: summarizeSessionTree([], {}),
    scores: candidates.map(({ trialKey }) => ({
      trialKey,
      score: 8,
      reason: "ok",
      voteId: trialKey,
      defects: [],
      falseAlarms: [],
    })),
  };
  const ref = "Basic checks pass. api_key: placeholder";
  const [{ plan: identity }] = [...planGrades(candidates, input, panel, ref, 1, [])];
  const saved = parseGrade(JSON.parse(safeJson({ ...done, ...identity, createdAt: 1 })));
  expect(saved.processRef).toBe(sha256(ref));
  expect([...planGrades(candidates, input, panel, ref, 1, [saved])]).toEqual([]);
  expect([
    ...planGrades([{ ...candidates[0], output: "changed" }, candidates[1]], input, panel, ref, 1, [
      saved,
    ]),
  ]).toHaveLength(1);
  const previous = { ...done, promptVersion: promptVersion(rubric, "v1") };
  expect(gradeKey(previous)).not.toBe(key);
  expect([...planGrades(candidates, input, panel, "reference", 1, [previous])]).toHaveLength(1);
  for (const stale of [
    { ...done, processRef: "old" },
    { ...done, metrics: { ...done.metrics, toolCalls: 1 } },
  ]) {
    expect([...planGrades(candidates, input, panel, "reference", 1, [stale])]).toHaveLength(1);
  }
  expect(plan.seed).toBe(shuffleSeed(judges[0].model, 1));
  expect(plan.seed).not.toBe(shuffleSeed("provider/model#medium", 1));
  const frozen = buildBlindBundles(candidates, rubric, "reference", 12, { kind: "clean" });
  const recorded = {
    ...done,
    seed: 12,
    unblind: frozen.unblind,
    packetDigest: packetDigest(
      input,
      frozen.unblind,
      new Map(candidates.map((c) => [c.trialKey, reviewDigest(c)])),
      done,
    ),
  };
  expect([...planGrades(candidates, input, panel, "reference", 1, [recorded])]).toEqual([]);
  expect([...planGrades(candidates, input, panel, "reference", 2, [recorded])][0].plan.seed).toBe(
    shuffleSeed(judges[0].model, 2),
  );
  const renamed = { id: id("another"), judges: [{ ...judges[0], id: id("alias") }] };
  expect([...planGrades(candidates, input, renamed, "reference", 1, [done])]).toEqual([]);
  const expanded = parsePanel({
    id: "expanded",
    judges: [{ id: "new", model: "other/judge" }, judges[0]],
  });
  expect(
    [...planGrades(candidates, input, expanded, "reference", 1, [done])].map(
      (g) => g.plan.judge.id,
    ),
  ).toEqual([id("new")]);
  for (const patch of [
    { judge: { ...judges[0], model: "provider/model#low" } },
    { judge: { ...judges[0], agent: "reviewer" } },
    { processRef: "changed" },
    { seed: 2 },
    { answerKeyVersion: "other" },
    { promptVersion: promptVersion(rubric, "v2") },
    { promptVersion: promptVersion({ criteria: ["different"] }) },
    { unblind: { "Candidate A": "one" } },
  ]) {
    expect(gradeKey({ ...plan, ...patch })).not.toBe(key);
  }
});
