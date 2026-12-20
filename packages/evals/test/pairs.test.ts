import { reviewDigest } from "../src/core/identity.ts";
import { summarizeSessionTree } from "../src/core/metrics.ts";
import { expect, test } from "bun:test";
import {
  parsePairResponse,
  pairVotes,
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
      reviewDigest: reviewDigest({ output: variant === "left" ? "alpha" : "beta" }),
      caseId: task.id,
      variantId: id(variant),
      rep,
      outcome: { status: "failed", exitCode: 1, reason: "process_exit", wallMs: 0 },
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

  const prompt = comparisonPrompt(pair, plan, "reference", (r) => ({
    output: r === pair.left ? "alpha" : "beta",
  }));
  expect(prompt).toContain("Length or thoroughness alone earns nothing");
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

test("flat pair responses normalize unsupported findings and reject malformed fields", () => {
  const reply = {
    winner: "A",
    summary: "B invented a bug.",
    differences: ["A minor supported: Better test", "B critical unsupported: Data loss"],
  };
  expect(parsePairResponse(reply)).toMatchObject({
    preference: "A",
    reasons: reply.summary,
    whatsDifferent: reply.summary,
    falseAlarmIndexes: [1],
    differences: [
      { presentIn: "A", importance: "minor" },
      { presentIn: "B", importance: "critical" },
    ],
  });
  for (const bad of [
    { winner: "both" },
    { summary: "" },
    { sumary: "extra" },
    { differences: ["C minor supported: bug"] },
    { differences: ["A high supported: bug"] },
    { differences: ["A minor unclear: bug"] },
    { differences: ["B meaningful unsupported: "] },
  ]) {
    expect(() => parsePairResponse({ ...reply, ...bad })).toThrow();
  }
});

test("paid pairs stay together; only latest eligible draw counts", () => {
  const plan = comparisonPlan(pair, judge, id("panel"), "ref", 1);
  const record = {
    ...plan,
    status: "completed" as const,
    voteId: "one",
    createdAt: 1,
    sessionId: "s",
    metrics: summarizeSessionTree([], {}),
    wallMs: 1,
    result: pairVerdict({
      preference: "none",
      reasons: "tied",
      differences: [],
      falseAlarmIndexes: [],
      whatsDifferent: "similar",
    }),
  };
  const history = [
    record,
    { ...record, createdAt: 3, voteId: "two" },
    { ...record, createdAt: 4, processRef: "changed" },
    { ...record, createdAt: 5, promptVersion: "old" },
    { ...record, createdAt: 6, metrics: { ...record.metrics, toolCalls: 1 } },
  ];
  expect(matchPairs([pair.left, row("other", "left", 2)], [pair.right], history)).toEqual([pair]);
  expect(pairVotes(pair, [judge], plan.panel, "ref", history).map((v) => v.voteId)).toEqual([
    "two",
  ]);
});
