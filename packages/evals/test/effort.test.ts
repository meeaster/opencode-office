import { test, expect } from "bun:test";
import { id, parsePanel, parseSpec } from "../src/core/parse.ts";
import { parseQuestion } from "../src/core/question-schema.ts";
import { trialKey } from "../src/core/matrix.ts";
import { evaluateQuestion } from "../src/core/questions.ts";
import { planIncrement } from "../src/core/increment.ts";
import type { RunSnapshot } from "../src/core/audit.ts";
import type { Trial } from "../src/core/types.ts";
import { summarizeSessionTree } from "../src/core/metrics.ts";

const panel = parsePanel({ id: "p", judges: [{ id: "j", model: "peer/j#medium" }] });
const spec = parseSpec({
  suite: "demo",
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
  area: "demo",
  purpose: "choose",
  title: "Effort",
  decision: "choose",
  selector: { suite: "demo", cases: "all", variants: { axes: { skill: "new" } }, panel: "p" },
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
      extraCases: 2,
      scoreGain: 0.5,
      costRatio: 2,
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
    grades: [
      {
        judge: panel.judges[0],
        panel: panel.id,
        seed: 1,
        unblind: {},
        processRef: "",
        metrics: metrics(1),
        wallMs: 240,
        scores,
      },
    ],
  };
}
test("effort applies the two independent gains and both guards separately per model", () => {
  const decision = (r: RunSnapshot) =>
    evaluateQuestion(q, [r], catalog).criteria.map((c) => c.result);
  expect(decision(sample())).toEqual(["met", "met"]);
  expect(decision(sample(2.01))).toEqual(["not_met", "not_met"]);
  expect(decision(sample(2, true))).toEqual(["not_met", "not_met"]);
  const r = sample();
  for (const score of r.grades[0].scores) {
    if (score.trialKey.startsWith("b__")) {
      for (const d of score.defects ?? []) {
        d.found = false;
      }
    }
  }
  expect(decision(r)).toEqual(["not_met", "met"]);
  expect(decision({ ...r, trials: r.trials.slice(1) })).toEqual(["insufficient", "met"]);
  expect(evaluateQuestion(q, [r], catalog).arms[0].wallMsPerTrial).toBe(123);
});
test("a small effort budget buys complete within-model pairs, never an unpaired arm", () => {
  const r = sample();
  const prior = { ...r, trials: r.trials.filter((t) => t.variantId.endsWith("medium")) };
  const plan = planIncrement([{ questions: [q], catalog }], [prior], {}, 2.1);
  expect(plan.cells).toBe(2);
  expect(plan.groups[0].cells.map((c) => c.variantId).sort()).toEqual([
    id("one-high"),
    id("one-medium"),
  ]);
});
