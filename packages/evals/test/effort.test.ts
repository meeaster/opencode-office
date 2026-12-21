import { votesByJudge } from "../src/core/question-report.ts";
import { sha256, packetDigest } from "../src/core/identity.ts";
import { matchups } from "../src/core/quality.ts";
import { comparisonPlan, link } from "../src/core/pairs.ts";
import { judgePrices, reviewerPrices } from "../src/core/effort-pricing.ts";
import { createEvalApi } from "../src/core/web-api.ts";
import { promptVersion, answerKeyVersion } from "../src/core/blind.ts";
import { test, expect } from "bun:test";
import { id, parsePanel, parseSpec } from "../src/core/parse.ts";
import { parseQuestion } from "../src/core/question-schema.ts";
import { trialKey } from "../src/core/matrix.ts";
import { evaluateQuestion, select } from "../src/core/questions.ts";
import { planIncrement, planner, questionPlan } from "../src/core/increment.ts";
import type { RunSnapshot } from "../src/core/audit.ts";
import type { Trial } from "../src/core/types.ts";
import { summarizeSessionTree } from "../src/core/metrics.ts";

const panel = parsePanel({ id: "p", judges: [{ id: "j", model: "peer/j#medium" }] });
const spec = parseSpec({
  questions: [],
  cells: [],
  eval: "demo",
  reps: 2,
  timeout: 60,
  cases: ["a", "b", "clean"].map((name) => ({
    id: name,
    prompt: "review",
    expect:
      name === "clean"
        ? { kind: "clean" }
        : { kind: "defects", defects: [{ id: "bug", description: "broken" }] },
  })),
  variants: ["one", "two"].flatMap((model) =>
    ["medium", "high"].map((effort) => ({
      id: model + "-" + effort,
      model: "test/" + model + "#" + effort,
      axes: { effort, skill: "new" },
      environment: { kind: "personal" },
    })),
  ),
});
const catalog = { ...spec, panels: [panel] };
const base = {
  id: "effort",
  ruleVersion: 2,
  quality: { panel: "p", minShare: 0.7 },
  area: "demo",
  purpose: "choose",
  title: "Effort",
  decision: "choose",
  selector: { eval: "demo", cases: "all", variants: { axes: { skill: "new" } }, panel: "p" },
  compare: { by: "variant" },
  measures: [
    "score",
    "cost_per_trial",
    "wall_ms_per_trial",
    "important_false_alarms",
    "defect_recall",
  ],
  settle: {
    minCases: 3,
    minReps: 2,
    criteria: ["one", "two"].map((name) => ({
      id: name,
      text: name,
      kind: "reviewer_effort",
      arm: name + "-high",
      against: name + "-medium",
    })),
  },
};
const doc = (data: unknown) => parseQuestion("---\n" + JSON.stringify(data) + "\n---\n");
const q = doc(base);
function metrics(cost: number) {
  return summarizeSessionTree(
    [
      {
        session: "s",
        model: "test/one",
        toolCalls: 0,
        errors: 0,
        cost,
        tokens: { input: 1, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ],
    {},
  );
}
function sample(cost = 2, alarm = false): RunSnapshot {
  const trials = spec.cases.flatMap((task) =>
    spec.variants.flatMap((v) =>
      [1, 2].map((rep): Trial => ({
        caseId: task.id,
        variantId: v.id,
        rep,
        outcome: {
          status: "completed",
          sessionId: "s",
          outputPath: "o",
          metrics: metrics(v.axes?.effort === "high" ? cost : 1),
          wallMs: 123,
        },
      })),
    ),
  );
  const scores = trials.map((t) => ({
    voteId: crypto.randomUUID(),
    trialKey: trialKey(t),
    score: t.variantId === "two-high" ? 8.5 : 8,
    reason: "r",
    defects: t.caseId === "clean" ? [] : [{ id: id("bug"), found: t.variantId === "one-high" }],
    falseAlarms:
      alarm && t.variantId.endsWith("high") && t.caseId === "clean"
        ? [{ text: "false", severity: "important" as const }]
        : [],
  }));
  return {
    spec,
    trials,
    checks: [],
    runId: id("prior"),
    grades: spec.cases.map((task) => ({
      status: "completed" as const,
      draw: 1,
      sessionId: "s",
      promptVersion: promptVersion(task.rubric),
      answerKeyVersion: answerKeyVersion(task.expect),
      judge: panel.judges[0],
      panel: panel.id,
      seed: 1,
      unblind: {},
      processRef: sha256(""),
      packetDigest: packetDigest(task, {}, new Map(), {
        processRef: sha256(""),
        promptVersion: promptVersion(task.rubric),
        answerKeyVersion: answerKeyVersion(task.expect),
      }),
      metrics: metrics(1 / 3),
      wallMs: 240,
      scores: scores.filter((s) => s.trialKey.startsWith(task.id + "__")),
    })),
  };
}
test("scores and costs alone never settle preference", () => {
  for (const r of [sample(), sample(2.01), sample(2, true)]) {
    expect(evaluateQuestion(q, [r], catalog).criteria.map((c) => c.result)).toEqual([
      "insufficient",
      "insufficient",
    ]);
  }
});
test("reuse priced medium votes, balance groups and charge only missing reps", () => {
  const r = sample();
  const prior = {
    ...r,
    trials: r.trials.filter(
      (t) => t.variantId.endsWith("medium") && t.rep === 1 && t.caseId !== "clean",
    ),
  };
  const plan = (budget: number) =>
    planIncrement([{ questions: [q], catalog }], [prior], {}, budget);
  const small = plan(8.8);
  expect(plan(4.18).cells).toBe(0);
  expect(small.groups[0].cells[0].subject).toMatchObject({
    source: "unobserved",
    usd: 2,
    uplift: { source: "default", factor: 2, from: "test/one#medium" },
  });
  expect(evaluateQuestion(q, [prior], catalog).arms.map((a) => a.displayName)).toEqual([
    "One · high",
    "One · medium",
    "Two · high",
    "Two · medium",
  ]);
  expect(small.cells).toBe(2);
  expect(small.groups.map((g) => g.cells[0].variantId)).toEqual([id("one-high"), id("two-high")]);
  expect(small.groups.every((g) => g.judges[0].variants.length === 1 && g.caseId !== "clean")).toBe(
    true,
  );
  expect(small.estUsd).toBeCloseTo(4 + (2 * (1 / 3) * (1 + 1 / 8)) / 2);
  const ungraded = planIncrement(
    [{ questions: [q], catalog }],
    [{ ...prior, grades: prior.grades.map((g) => ({ ...g, promptVersion: "retired" })) }],
    {},
    80,
  );
  expect(ungraded.cells).toBe(20);
  expect(ungraded.groups.slice(0, 6).every((g) => g.cells.every((c) => c.rep === 1))).toBe(true);
  const full = plan(80);
  expect(full.cells).toBe(20);
  const pair = full.groups.filter(
    (g) => g.caseId === "a" && g.cells.some((c) => c.variantId === "one-high"),
  );
  expect(pair.map((g) => g.cells.length)).toEqual([1, 2]);
  expect(pair[1].cells.map((c) => c.rep)).toEqual([2, 2]);
});

const judges = parsePanel({
  id: "p",
  judges: [
    { id: "low", model: "peer/j#medium" },
    { id: "high", model: "peer/j#high" },
    { id: "third", model: "external/other#high" },
  ],
});
const calibrationCatalog = { ...catalog, panels: [judges] };
function calibrationSample() {
  const r = sample();
  const trial = r.trials[0];
  const grade = r.grades[0];
  if (grade.status === "quota_exhausted") {
    throw Error("Expected completed grade");
  }
  const votes = judges.judges.map((judge, i) => ({
    ...grade,
    judge,
    metrics: metrics(i === 1 ? 2 : 1),
    scores: [
      {
        ...grade.scores[0],
        score: [3, 7, 7][i],
        defects: [{ id: id("bug"), found: i !== 0 }],
        falseAlarms: i === 0 ? [{ severity: "important" as const, text: "bad" }] : [],
      },
    ],
  }));
  const data = {
    ...base,
    quality: undefined,
    purpose: "calibrate",
    referenceStatus: "draft",
    compare: { by: "judge" },
    measures: [
      "classification",
      "severity_agreement",
      "consensus_mae",
      "repeat_drift",
      "cost_per_vote",
      "wall_ms_per_vote",
    ],
    references: [
      {
        run: r.runId,
        trial: trialKey(trial),
        version: answerKeyVersion(spec.cases[0].expect),
      },
    ],
    settle: {
      minCases: 1,
      minReps: 1,
      criteria: [
        {
          id: "pair",
          text: "pair",
          kind: "judge_effort",
          arm: "high",
          against: "low",
          maeGain: 0.3,
          driftRatio: 0.5,
        },
      ],
    },
  };
  return { data, r: { ...r, grades: votes } };
}
test("judge effort compares pinned reviews, excludes self and omits severity ties", () => {
  const { r, data } = calibrationSample();
  const question = doc(data);
  const detail = evaluateQuestion(question, [r], calibrationCatalog);
  expect(detail.arms.find((a) => a.key === "high")?.displayName).toBe("J · high");
  expect(detail.criteria[0].result).toBe("met");
  expect(detail.arms.find((a) => a.key === "low")?.judgeMetrics).toMatchObject({
    classification: null,
    classifiedFindings: 0,
    falseAlarmAgreement: 0,
    severityAgreement: 0,
    consensusMae: 4,
    repeatDrift: null,
    costPerVote: 1,
    wallMsPerVote: 240,
  });
  expect(detail.arms.find((a) => a.key === "high")?.judgeMetrics).toMatchObject({
    classification: null,
    classifiedFindings: 0,
    falseAlarmAgreement: null,
    severityAgreement: null,
    consensusMae: 2,
  });
  expect(
    planIncrement([{ questions: [question], catalog: calibrationCatalog }], [r], {}, 10).cells,
  ).toBe(0);
  expect(() => doc({ ...data, measures: ["score"] })).toThrow();
  r.grades[1].metrics = metrics(2.01);
  expect(evaluateQuestion(question, [r], calibrationCatalog).criteria[0].result).toBe("met");
  Object.assign(r.grades[1], { answerKeyVersion: "stale" });
  const missing = evaluateQuestion(question, [r], calibrationCatalog);
  expect(missing.criteria[0].result).toBe("insufficient");
  expect(missing.gaps[0].estUsd).toBeCloseTo(2.01 * 4.5);
  const cold = evaluateQuestion(
    question,
    [{ ...r, grades: [r.grades[0], r.grades[2]] }],
    calibrationCatalog,
  );
  expect(cold.gaps[0].estUsd).toBe(9);
  expect(cold.gaps[0].text).toContain("unobserved: 2.00× peer/j#medium, default");
});
test("verified review truth penalizes skipped and invented findings and alarms independently of peer scores", () => {
  const { r, data } = calibrationSample();
  const labels = {
    ...data.references[0],
    split: "holdout",
    defects: ["bug"],
    acceptable: [],
    falseAlarm: false,
  };
  const measure = (referenceStatus: string, ref: unknown) =>
    evaluateQuestion(
      doc({ ...data, referenceStatus, references: [ref] }),
      [r],
      calibrationCatalog,
    ).arms.find((a) => a.key === "low")?.judgeMetrics;
  expect(() => measure("verified", data.references[0])).toThrow();
  expect(() => measure("verified", { ...labels, defects: ["unknown"] })).toThrow();
  expect(measure("draft", labels)?.classification).toBeNull();
  expect(measure("verified", labels)).toMatchObject({
    classification: 0,
    classifiedFindings: 2,
    falseAlarmAccuracy: 0,
    consensusMae: 4,
    bySplit: { holdout: { n: 2, value: 0 }, dev: { n: 0, value: null } },
  });
  expect(measure("verified", { ...labels, falseAlarm: true })?.classification).toBe(0.5);
  expect(measure("verified", { ...labels, defects: [], falseAlarm: true })?.classification).toBe(1);
  r.grades[0].scores[0].defects[0].found = true;
  expect(measure("verified", { ...labels, defects: [], falseAlarm: true })?.classification).toBe(
    0.5,
  );
});

test("drift requires matching grade keys on both sides and a positive baseline", () => {
  const { r, data } = calibrationSample();
  const question = doc(data);
  const verdict = () => evaluateQuestion(question, [r], calibrationCatalog).criteria[0].result;
  const [low, high, third] = r.grades;
  low.scores[0] = { ...high.scores[0], score: 5 };
  high.scores[0].score = 5;
  third.scores[0].score = 5;
  expect(verdict()).toBe("insufficient");
  const repeat = (g: typeof low, n: number) => ({
    ...g,
    draw: n,
    scores: [{ ...g.scores[0], score: n }],
  });
  r.grades.push(
    repeat(low, 7),
    repeat(low, 3),
    { ...repeat(high, 6), seed: 4 },
    { ...repeat(high, 4), seed: 5 },
  );
  expect(verdict()).toBe("insufficient");
  for (const g of r.grades) {
    g.seed = high.seed;
  }
  expect(verdict()).toBe("met");
  for (const grade of r.grades) {
    grade.scores[0].score = 5;
  }
  expect(verdict()).toBe("not_met");
  expect(
    evaluateQuestion(question, [r], calibrationCatalog).arms.find((a) => a.key === "high")
      ?.judgeMetrics,
  ).toMatchObject({ repeatDrift: 0, repeatDriftReason: null });
});

test("scoped model API keeps missing arms pending and links encoded profiles to matched evidence", async () => {
  const r = sample();
  const prior = { ...r, trials: r.trials.filter((t) => t.variantId.endsWith("medium")) };
  const detail = evaluateQuestion(q, [prior], catalog);
  const { data, r: grades } = calibrationSample();
  const judge = evaluateQuestion(doc(data), [grades], calibrationCatalog);
  const api = createEvalApi({
    questions: () => [detail, judge],
    listRuns: () => [],
    loadAllRuns: () => [],
    loadRun: () => r,
  });
  const get = (path: string) => api(new Request("http://localhost/api/models" + path));
  const rows = async (path: string) => {
    const body = await (await get(path)).json();
    if (!body || typeof body !== "object" || !("rows" in body) || !Array.isArray(body.rows)) {
      throw Error("Expected rows");
    }
    return { rows: body.rows };
  };
  const index = await rows("?role=reviewer&eval=demo");
  expect(index.rows).toHaveLength(2);
  expect(index.rows[0]).toMatchObject({
    chosen: null,
    verdict: "pending",
    paired: { missing: 6, scoreDelta: null },
    cells: [
      { effort: "medium", n: 6 },
      {
        effort: "high",
        n: 0,
        score: null,
        scoreReason: "no reviews",
        cost: null,
        costReason: "no reviews",
      },
    ],
  });
  const profile = await (await get("/" + encodeURIComponent("peer/j#high") + "?role=judge")).json();
  if (
    !profile ||
    typeof profile !== "object" ||
    !("cell" in profile) ||
    !("evidence" in profile) ||
    !Array.isArray(profile.evidence)
  ) {
    throw Error("Expected profile");
  }
  expect(profile.cell).toMatchObject({
    displayName: "J · high",
    judgeMetrics: { repeatDrift: null, repeatDriftReason: "no repeat votes" },
    selected: false,
    provisional: true,
    chosen: true,
    questionIds: ["effort"],
  });
  expect(profile.evidence[0].voteIds).toEqual([]);
  expect((await get("?role=other")).status).toBe(400);
  expect((await get("/unknown?role=judge")).status).toBe(404);
  expect((await rows("?role=judge&eval=other")).rows).toHaveLength(0);
  const settled = evaluateQuestion(q, [r], catalog);
  expect(settled.comparisons[0].decision).toMatchObject({
    group: "One",
    verdict: "pending",
    provisional: true,
    reason: { extraDefectCases: 2, costRatio: 2, timeDelta: 0 },
  });
  expect(settled.comparisons[0].paired.changedCases).toEqual([id("a"), id("b")]);
});

test("unseen reviewer effort learns only from matched case and skill pairs", () => {
  const r = sample(1.6);
  const history = { ...r, trials: r.trials.filter((t) => t.variantId !== "two-high") };
  const plan = planIncrement([{ questions: [q], catalog }], [history], {}, 10);
  expect(plan.groups[0].cells[0].subject).toEqual({
    factor: 2,
    reservedUsd: 3.2,
    source: "unobserved",
    usd: 1.6,
    basis: "case-effort",
    uplift: { from: "test/two#medium", factor: 1.6, source: "matched", models: ["test/one"] },
  });
});
test("judge estimates use nearest effort, median matched uplift and compounded fallback", () => {
  const { r } = calibrationSample();
  const sample = (model: string, usd: number, trialKey = "t") => ({
    ...r.grades[0],
    judge: { id: id("j"), model },
    metrics: metrics(usd),
    scores: [{ ...r.grades[0].scores[0], trialKey }],
  });
  const price = judgePrices([
    {
      ...r,
      grades: [
        sample("p/a#medium", 1),
        sample("p/a#high", 3),
        sample("p/a#high", 100, "unmatched"),
        sample("p/b#medium", 2),
        sample("p/b#high", 4),
        sample("p/c#low", 1),
        sample("p/c#medium", 4),
        sample("p/d#low", 1),
      ],
    },
  ]);
  expect(price("p/c#high", 2)).toEqual({
    source: "unobserved",
    usd: 15,
    uplift: { from: "p/c#medium", factor: 2.5, source: "matched", models: ["p/b", "p/a"] },
  });
  expect(price("p/c#medium", 2)).toEqual({ source: "unobserved", basis: "scaled-request", usd: 6 });
  expect(price("p/d#max", 1)).toMatchObject({
    source: "unobserved",
    usd: 8,
    uplift: { source: "default", factor: 8 },
  });
  expect(price("p/unknown#max", 1)).toBeUndefined();
});

test("reviewer coverage reuses reviews with stale votes but keeps measured costs and eligible scores", () => {
  const r = sample();
  const trials = r.trials.filter((t) => t.variantId === "one-medium");
  const first = trials[0].outcome;
  if (first.status !== "completed") {
    throw Error("expected completed review");
  }
  first.metrics.partial = true;
  first.metrics.partialReasons = ["message history unavailable"];
  const grades = r.grades.map((g, i) => (i === 1 ? g : { ...g, answerKeyVersion: "stale" }));
  const detail = evaluateQuestion(q, [{ ...r, trials, grades }], catalog);
  const comparison = detail.comparisons[0];
  expect(comparison.paired.missing).toBe(6);
  expect(detail.gaps[0].text).toContain("need 6 more reviews");
  expect(detail.gaps[1].text).toContain("6 missing pair votes including 6 future pairs");
  expect(detail.optionalGrades?.count).toBeGreaterThan(0);
  const cold = evaluateQuestion(q, [], catalog);
  expect(cold.gaps.slice(0, 2)).toMatchObject([
    { kind: "reviews", count: 12, estUsd: null },
    { kind: "pairVotes", count: 6, estUsd: null },
  ]);
  expect(cold.optionalGrades?.estUsd).toBeNull();
  const arm = detail.arms.find((a) => a.key === "one-medium");
  expect(arm).toMatchObject({ score: 8, costPerTrial: 1, partial: true });
  expect(comparison.base.observed).toMatchObject({
    n: 6,
    scoredReviews: 2,
    score: arm?.score,
    scoreReason: "4 reviews without eligible current-key votes",
    cost: arm?.costPerTrial,
    partial: true,
    costReason: "message history unavailable",
    knownBugs: 1,
  });
  const ungraded = evaluateQuestion(q, [{ ...r, trials, grades: [] }], catalog).comparisons[0].base
    .observed;
  expect(ungraded).toMatchObject({
    n: 6,
    score: null,
    scoreReason: "no eligible current-key votes",
    cost: 1,
    bugsCaught: null,
  });
  const matched = evaluateQuestion(q, [r], catalog);
  expect(matched.comparisons[0].paired.blockers).not.toContain("pricing");
  expect(matched.comparisons[0].paired.costRatio).toBeNull();
});

test("each blind request has one price, matched by judge and number of reviews", () => {
  const { r } = calibrationSample();
  const g = r.grades[0];
  const bundle = (size: number, cost: number) => ({
    ...g,
    metrics: metrics(cost),
    scores: Array.from({ length: size }, (_, i) => ({ ...g.scores[0], trialKey: String(i) })),
  });
  const partial = bundle(1, 100);
  partial.metrics.partial = true;
  const price = judgePrices([
    { ...r, grades: [bundle(6, 0.12), bundle(1, 0.05), bundle(1, 0.07), partial] },
  ]);
  expect(price(g.judge.model, 1)).toMatchObject({ basis: "request", source: "observed" });
  expect(price(g.judge.model, 1)?.usd).toBeCloseTo(0.06);
  expect(price(g.judge.model, 6)?.usd).toBeCloseTo(0.12);
});

test("review prices use same-case evidence before scaling or averaging", () => {
  const r = sample();
  const [medium, high, peer] = spec.variants;
  function observed(caseId: string, v: typeof medium, cost: number): Trial {
    const t = r.trials.find((t) => t.caseId === caseId && t.variantId === v.id);
    if (!t || t.outcome.status !== "completed") {
      throw Error("missing fixture");
    }
    return { ...t, outcome: { ...t.outcome, metrics: metrics(cost) } };
  }
  const cases = spec.cases.map((c, i) => ({ ...c, size: 100 * (i + 1) }));
  const [a, , clean] = cases;
  const quote = (...trials: Array<Trial>) =>
    reviewerPrices([{ ...r, spec: { ...spec, cases }, trials }]);
  const anchor = observed("a", medium, 2),
    other = observed("b", medium, 4);
  const price = quote(
    anchor,
    other,
    observed("b", high, 6),
    observed("b", peer, 2),
    observed("clean", peer, 5),
  );
  const prior = { ...r, spec: { ...spec, cases }, trials: [anchor, other, observed("b", high, 6)] };
  const filtered = { ...catalog, cases, variants: spec.variants };
  const plan = questionPlan(
    [{ questions: [q], catalog: filtered }],
    planner([prior], {}, 8, { caseId: a.id, variants: [high.id] }),
  );
  expect(plan.groups).toMatchObject([
    { cells: [{ variantId: high.id, subject: { basis: "case-effort", usd: 3 } }] },
  ]);
  expect(price(medium, a)).toMatchObject({ basis: "same-case", usd: 2 });
  expect(price(high, a)).toMatchObject({
    basis: "case-effort",
    usd: 3,
    uplift: { factor: 1.5, source: "matched" },
  });
  expect(price(medium, clean)).toMatchObject({
    basis: "case-model",
    usd: 10,
    ratios: [{ model: peer.model, factor: 2 }],
  });
  expect(quote(anchor, other)(medium, clean)).toMatchObject({ basis: "case-size", usd: 6 });
  expect(quote(anchor, other)(medium, { id: clean.id })).toMatchObject({ basis: "global", usd: 3 });
});

function pairedSample() {
  const r = sample(8);
  const rows = select(q, [r], catalog);
  const groups = matchups(q, rows, catalog);
  const records = groups.flatMap((group) =>
    group.pairs.map(({ pair, judges }, i) => {
      const plan = comparisonPlan(pair, judges[0], panel.id, "", 1);
      const side = plan.unblind.A === link(pair.left) ? ("A" as const) : ("B" as const);
      return {
        ...plan,
        status: "completed" as const,
        voteId: crypto.randomUUID(),
        createdAt: 10 + i,
        sessionId: "fixture",
        metrics: metrics(0.1),
        wallMs: 10,
        result: {
          preference: side,
          reasons: "more precise",
          whatsDifferent: "One specific finding.",
          differences: [{ text: "finding", presentIn: side, importance: "meaningful" as const }],
          falseAlarmIndexes: Array<number>(),
        },
      };
    }),
  );
  return { r, records };
}
test("current scores under another process reference are incomparable until superseded", () => {
  const { r, records } = pairedSample();
  const ordinary = { ...panel, id: id("scores") };
  const question = doc({ ...base, selector: { ...base.selector, panel: ordinary.id } });
  const reference = "Separate scoring instructions";
  const definitions = {
    ...catalog,
    panels: [panel, ordinary],
    references: new Map([[ordinary.id, reference]]),
  };
  const grades = r.grades.map((g, i) => {
    const unblind = Object.fromEntries(g.scores.map((s, j) => [String(j), s.trialKey]));
    const grade = { ...g, unblind, panel: ordinary.id, processRef: sha256(reference) };
    return { ...grade, packetDigest: packetDigest(spec.cases[i], unblind, new Map(), grade) };
  });
  const report = () =>
    evaluateQuestion(question, [{ ...r, grades, pairs: records }], definitions).assessments;
  expect(report()?.score).toEqual({
    matched: 0,
    agreed: 0,
    ties: 0,
    unavailable: { process_mismatch: records.length },
  });
  for (const grade of grades) {
    grade.promptVersion = "retired";
  }
  expect(report()?.score.unavailable).toEqual({ stale: records.length });
});
test("cold pair preview reprices peak same-provider and effort usage without authorizing dispatch", () => {
  const { r, records } = pairedSample();
  const pairs = records.slice(0, 4).map((p, i) => ({
    ...p,
    judge: {
      ...p.judge,
      model: ["peer/j#medium", "peer/j#medium", "other/j#medium", "peer/j#high"][i],
    },
    metrics: {
      ...p.metrics,
      partial: false,
      tokens: { input: 10, cacheRead: i * 100, cacheWrite: 5, output: 20, reasoning: 10 },
    },
  }));
  const runs = [{ ...r, pairs }];
  const target = "peer/new#medium";
  expect(judgePrices(runs)(target, 2, true)).toBeUndefined();
  expect(judgePrices(runs, "usd", { "peer/new": { input: 2 } })(target, 2, true)).toBeUndefined();
  const quote = judgePrices(runs, "usd", { "peer/new": { input: 2, output: 5 } });
  expect(quote(target, 2, true)).toMatchObject({
    basis: "pair-uncached-peak",
    usd: expect.closeTo(380 / 1e6, 9),
  });
  expect(quote(target, 2)).toBeUndefined();
});
test("blind preference, not cost or score, settles each model with paired confidence", () => {
  const { r, records } = pairedSample();
  const detail = evaluateQuestion(q, [{ ...r, pairs: records }], catalog);
  expect(detail.status).toBe("met");
  expect(detail.quality?.groups[0]).toMatchObject({
    state: "Yes",
    byJudge: [{ arm: 6, against: 0, ties: 0, comparable: 0 }],
    arm: { defectRecall: 1, n: 6, share: 1, interval95: [1, 1], differences: { meaningful: 6 } },
    against: { share: 0 },
    total: 6,
  });
  expect(detail.confidence.value).toBe(100);
  expect(detail.comparisons[0].decision).toMatchObject({
    verdict: "switch",
    reasonCode: "preference",
    provisional: false,
  });
  const flagged = records[0].result;
  flagged.falseAlarmIndexes.push(0);
  const bad = evaluateQuestion(q, [{ ...r, pairs: records }], catalog);
  expect(bad.criteria.map((c) => c.result)).toEqual(["not_met", "met"]);
  expect(bad.quality?.groups[0].arm.seriousFalseAlarms).toBe(1);
  expect(bad.quality?.groups[0].state).toBe("Didn't meet the improvement bar");
  expect(bad.criteria[0].detail).toContain("100.0%");
  expect(bad.criteria[0].detail).toContain("vetoed");
  expect(bad.confidence.value).toBeLessThan(100);
  records[0].answerKeyVersion = "stale";
  const partial = evaluateQuestion(q, [{ ...r, pairs: records }], catalog);
  expect(partial.criteria[0].result).toBe("insufficient");
  expect(partial.quality?.groups[0]).toMatchObject({
    state: "Too early · leaning high",
    total: 5,
    verdict: { status: "Too early", lean: "Leaning high" },
    progress: { completed: 5, required: 6, minCases: 3, minReps: 2, completedCases: 2 },
    arm: {
      identity: { effort: "high" },
      measureRows: [
        { label: "Majority recall" },
        { label: "False alarms", n: 5 },
        { unit: "characters" },
        { unit: "ms" },
        { unit: "USD" },
        { label: "Judging time", n: 5, value: 5, partial: true },
        { label: "Judging cost", n: 5, value: expect.closeTo(0.05, 8), partial: true },
      ],
    },
  });
  expect(partial.confidence.value).toBe(83);
  expect(partial.gaps).toMatchObject([
    { kind: "pairVotes", count: 1, estUsd: expect.closeTo(0.1, 8) },
  ]);
});

test("audit API counts eligible votes once across questions while retaining stale requests", async () => {
  const { r, records } = pairedSample();
  const run = { ...r, pairs: records };
  records[0].promptVersion = "retired";
  const detail = evaluateQuestion(q, [run], catalog);
  const api = createEvalApi({
    questions: () => [detail, detail],
    listRuns: () => [run.runId],
    loadAllRuns: () => [run],
    loadRun: () => run,
  });
  const response = await api(new Request("http://localhost/api/audit"));
  expect(await response.json()).toMatchObject({
    eligible: { ordinary: 24, pairs: 11 },
    historical: { ordinary: 24, pairs: 12 },
    judges: [{ votes: 24, tendencies: { votes: 11 }, requests: 15 }],
  });
});

test("a quota hold cannot turn a partly judged comparison into a settled decision", () => {
  const { r, records } = pairedSample();
  const judge = { id: id("held"), model: "blocked/j#high" };
  const stop = {
    ...records[0],
    judge,
    status: "quota_exhausted" as const,
    provider: "blocked",
    model: judge.model,
    message: "HTTP 402",
  };
  const detail = evaluateQuestion(q, [{ ...r, pairs: [...records, stop] }], {
    ...catalog,
    panels: [{ ...panel, judges: [...panel.judges, judge] }],
  });
  expect(detail.criteria[0]).toMatchObject({ result: "insufficient", confidence: { coverage: 0 } });
  expect(detail.quality?.groups[0].pairs[0].missing).toEqual([judge]);
  expect(detail.quality?.groups[0].judging).toMatchObject({
    judgePartial: true,
    judgeTimePartial: true,
  });
});

test("peer agreement excludes the judge itself, split peers and other draws", () => {
  const { r, records } = pairedSample();
  const pair = evaluateQuestion(q, [{ ...r, pairs: records }], catalog).quality?.groups[0].pairs[0];
  if (!pair) {
    throw Error("Missing pair");
  }
  const vote = pair.votes[0];
  const ballot = (model: string, preferred: typeof vote.preferred, draw = 1) => ({
    ...vote,
    judge: { ...vote.judge, model },
    preferred,
    draw,
    voteId: model + draw,
  });
  const report = votesByJudge([
    {
      ...pair,
      votes: [
        ballot("x/a#high", "arm"),
        ballot("x/b#high", "arm"),
        ballot("x/c#high", "none"),
        ballot("x/a#high", "against", 2),
      ],
    },
  ]);
  expect(report).toMatchObject([
    { arm: 1, against: 1, ties: 0, comparable: 0, agreements: 0 },
    { arm: 1, comparable: 0 },
    { ties: 1, comparable: 1, agreements: 0 },
  ]);
});

test("skill prices, durations and review lengths stay within each model and pair", () => {
  const variants = spec.variants.map((v) => ({
    ...v,
    model: v.model.split("#")[0] + "#medium",
    axes: { skill: id(v.axes?.effort === "high" ? "new" : "none") },
  }));
  const skill = doc({
    ...base,
    selector: { ...base.selector, variants: variants.map((v) => v.id) },
    compare: { by: "skill" },
    settle: {
      ...base.settle,
      criteria: ["one", "two"].map((name) => ({
        id: name,
        text: name,
        kind: "preference",
        model: `test/${name}#medium`,
        arm: "new",
        against: "none",
      })),
    },
  });
  const run = sample();
  const trials = run.trials.filter((t) => !(t.variantId === "two-medium" && t.rep === 2));
  for (const t of trials) {
    if (t.outcome.status === "completed" && t.variantId === "two-high") {
      t.outcome.metrics = metrics(t.rep === 2 ? 100 : 5);
      t.outcome.wallMs = 200;
    }
  }
  const characters = new Map(trials.map((t) => [trialKey(t), t.rep === 1 ? 30 : 50]));
  const detail = evaluateQuestion(
    skill,
    [{ ...run, trials, characters, spec: { ...spec, variants } }],
    { ...catalog, variants },
  );
  expect(detail.quality?.groups).toMatchObject([
    {
      state: "Too early · no lean",
      arm: { n: 6, cost: 2, wallMs: 123, characters: 40, alarms: null },
    },
    { arm: { n: 3, cost: 5, wallMs: 200, characters: 30 }, against: { n: 3, cost: 1 } },
  ]);
});

test("future pair roster uses the reused reviewer and the planned opposite variant", () => {
  const variants = ["openai/gpt-first", "local/other", "third/reviewer"].map((model, i) => ({
    ...spec.variants[i],
    model,
    axes: { model: id(i < 2 ? "left" : "right") },
  }));
  const question = doc({
    ...base,
    judgePolicy: "cross-family",
    selector: { ...base.selector, variants: variants.map((v) => v.id) },
    compare: { by: "model" },
    settle: {
      minCases: 1,
      minReps: 1,
      criteria: [
        { id: "match", kind: "preference", text: "compare", arm: "left", against: "right" },
      ],
    },
  });
  const library = {
    ...catalog,
    variants,
    panels: [parsePanel({ id: "p", judges: [{ id: "j", model: "openai/gpt-judge" }] })],
  };
  const r = sample();
  const trials = variants.slice(1).map((v) => ({ ...r.trials[0], variantId: v.id }));
  const detail = (n: number) =>
    evaluateQuestion(
      question,
      [{ ...r, spec: { ...spec, variants }, grades: [], trials: trials.slice(0, n) }],
      library,
    );
  expect(detail(1).gaps.filter((g) => g.kind === "setup")).toHaveLength(0);
  expect(detail(1).gaps.find((g) => g.kind === "pairVotes")?.count).toBe(1);
  expect(detail(2).quality?.groups[0].pairs[0].missing).toHaveLength(1);
});

test("dev and holdout question and model GETs expose only calibration aggregates", async () => {
  const { r, data } = calibrationSample();
  for (const split of ["dev", "holdout"]) {
    const ref = {
      ...data.references[0],
      split,
      defects: ["bug"],
      acceptable: [],
      falseAlarm: false,
    };
    const d = evaluateQuestion(
      doc({ ...data, referenceStatus: "verified", references: [ref] }),
      [r],
      calibrationCatalog,
    );
    const api = createEvalApi({
      questions: () => [d],
      listRuns: () => [],
      loadRun: () => r,
      review: () => "private control",
      loadAllRuns: () => [],
    });
    for (const path of ["runs/private", "runs/private/trials/" + ref.trial]) {
      const res = await api(new Request("http://localhost/api/" + path));
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain("private control");
    }
    for (const path of [
      "questions",
      "questions/effort",
      "models",
      "models/" + encodeURIComponent("peer/j#high") + "?role=judge",
    ]) {
      const res = await api(new Request("http://localhost/api/" + path));
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body).not.toMatch(
        /"(references|referenceSetId|trial|version|acceptable|falseAlarm|split)":/,
      );
      if (path === "questions/effort") {
        expect(JSON.parse(body).targets).not.toHaveProperty("coverage");
      }
      expect(body).not.toContain(ref.trial);
      expect(body).not.toContain(ref.version);
      if (path !== "questions") {
        expect(body).toContain('"classifiedFindings":');
      }
    }
  }
});
test("missing pair votes never produce zero ordinary gap counts", () => {
  const { r, records } = pairedSample();
  const report = evaluateQuestion(q, [{ ...r, pairs: records.slice(1) }], catalog);
  expect(report.gaps.some((g) => g.kind === "pairVotes" && g.count)).toBe(true);
  expect(report.gapCounts).toBeUndefined();
});

test("a judged matchup cannot give the question a lean while another has no votes", () => {
  const { r, records } = pairedSample();
  const d = evaluateQuestion(q, [{ ...r, pairs: records.slice(0, 4) }], catalog);
  expect(d.quality?.groups.map((g) => g.total)).toEqual([4, 0]);
  expect(d.quality?.groups[0].verdict.lean).toBe("Leaning high");
  expect(d.leaning).toBeNull();
  expect(d.verdict.lean).toBe("No overall lean");
});
