import { expect, test } from "bun:test";
import {
  comparisonPlan,
  comparisonPrompt,
  link,
  matchPairs,
  pairKey,
  pairVerdict,
  parsePair,
} from "../src/core/pairs.ts";
import { id, parseCase } from "../src/core/parse.ts";
import type { Row } from "../src/core/questions.ts";
const task = parseCase({
  id: "task",
  prompt: "inspect",
  source: "abc",
  expect: {
    kind: "defects",
    defects: [{ id: "bug", description: "problem", evidence: "private proof" }],
  },
});
function row(run: string, variant: string, rep = 1): Row {
  return {
    run: id(run),
    trial: {
      caseId: task.id,
      variantId: id(variant),
      rep,
      outcome: { status: "failed", exitCode: 1, stderrTail: "", wallMs: 0 },
    },
    model: "private/model",
    key: id(variant),
    task,
    votes: [],
  };
}
const judge = { id: id("j"), model: "peer/m#high" };
const pair = { left: row("first", "left"), right: row("other", "right") };
test("prefer shared runs, pair each repetition once, never cross changes", () => {
  const later = row("other", "left", 2);
  expect(matchPairs([pair.left, later], [pair.right])).toEqual([
    { left: later, right: pair.right },
  ]);
  expect(matchPairs([pair.left], [{ ...pair.right, task: { ...task, source: "def" } }])).toEqual(
    [],
  );
});
test("pair identity covers run, draw, judge, process and order; prompt contains only blinded evidence", () => {
  const plan = comparisonPlan(pair, judge, id("panel"), "reference", 1);
  const prompt = comparisonPrompt(pair, plan, (r) => ({
    output: r === pair.left ? "alpha" : "beta",
  }));
  expect(prompt).not.toMatch(/private|first\/|other\/|peer\/|trialKey|variantId/);
  const packet: { candidates: Array<{ label: string; output: string }> } = JSON.parse(
    prompt.split("\n")[1],
  );
  expect(packet.candidates.map((c: { label: string }) => c.label)).toEqual(["A", "B"]);
  expect(packet.candidates[0].output).toBe(plan.unblind.A === link(pair.left) ? "alpha" : "beta");
  expect(pairKey(plan)).toBe(pairKey({ ...plan, panel: id("alias") }));
  for (const other of [
    { ...plan, draw: 2 },
    { ...plan, judge: { ...judge, agent: "another" } },
    { ...plan, processRef: "new" },
    { ...plan, unblind: { A: plan.unblind.B, B: plan.unblind.A } },
    comparisonPlan({ ...pair, left: row("rerun", "left") }, judge, id("panel"), "reference", 1),
  ]) {
    expect(pairKey(other)).not.toBe(pairKey(plan));
  }
  expect(
    parsePair({
      ...plan,
      createdAt: 1,
      voteId: "v",
      status: "quota_exhausted",
      provider: "peer",
      model: judge.model,
      message: "HTTP 429",
      wallMs: 1,
    }).status,
  ).toBe("quota_exhausted");
});
test("pair verdict validates preference, importance and explicit false alarm references", () => {
  const output: ReturnType<typeof pairVerdict> = {
    preference: "none",
    reasons: "similar",
    whatsDifferent: "One extra nit.",
    differences: [{ text: "unsupported", importance: "minor", presentIn: "A" }],
    falseAlarmIndexes: [0],
  };
  expect(pairVerdict(output)).toEqual(output);
  for (const invalid of [
    { preference: "both" },
    { reasons: "" },
    { falseAlarmIndexes: [1] },
    { differences: [{ ...output.differences[0], importance: "large" }] },
  ]) {
    expect(() => pairVerdict({ ...output, ...invalid })).toThrow();
  }
});
