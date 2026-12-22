import { expect, test } from "bun:test";
import type { RunSnapshot } from "../src/core/audit.ts";
import { summarizeSessionTree } from "../src/core/metrics.ts";
import { comparisonPlan, link, parsePairResponse } from "../src/core/pairs.ts";
import { id, parsePanel, parseSpec } from "../src/core/parse.ts";
import { matchups } from "../src/core/quality.ts";
import { parseQuestion } from "../src/core/question-schema.ts";
import { evaluateQuestion, select } from "../src/core/questions.ts";
import { countedJudges } from "../src/core/votes.ts";
import { publicQuestion } from "../src/core/web-evidence.ts";

const q = parseQuestion(`---
id: best
title: Which?
area: demo
purpose: choose
decision: Select a reviewer
selector: {eval: demo, cases: all, variants: [a,b,c], panel: p}
compare: {by: model}
measures: [score]
judgePolicy: cross-family
ruleVersion: 2
quality: {panel: p, minShare: 0.7}
settle:
  minCases: 1
  minReps: 1
  criteria:
    - {id: ab, kind: preference, arm: a, against: b, text: A vs B}
    - {id: ca, kind: preference, arm: c, against: a, text: C vs A}
    - {id: bc, kind: preference, arm: b, against: c, text: B vs C}
---
`);
const panel = parsePanel({
  id: "p",
  judges: ["one", "two"].map((name) => ({ id: name, model: `peer/${name}` })),
  alsoCount: [{ id: "self", model: "subject/judge" }],
});
const seats = countedJudges(panel);
const spec = parseSpec({
  questions: [],
  cells: [],
  eval: "demo",
  reps: 1,
  timeout: 5,
  cases: ["first", "second"].map((name) => ({
    id: name,
    prompt: "Inspect",
    expect: { kind: "clean" },
  })),
  variants: ["a", "b", "c"].map((name) => ({
    id: name,
    model: `subject/${name}`,
    environment: { kind: "personal" },
  })),
});
const metrics = summarizeSessionTree([], {});
const run: RunSnapshot = {
  runId: id("test"),
  spec,
  checks: [],
  grades: [],
  trials: spec.cases.flatMap((task) =>
    spec.variants.map((v) => ({
      caseId: task.id,
      variantId: v.id,
      rep: 1,
      outcome: {
        status: "completed" as const,
        sessionId: "s",
        wallMs: 1,
        metrics,
        outputPath: "o",
      },
    })),
  ),
};
const catalog = { ...spec, panels: [panel] };
const groups = matchups(q, select(q, [run], catalog), catalog);
function ballot(group: number, seat: number, choice: string, flagged = false, task = 0) {
  const pair = groups[group].pairs[task];
  const plan = comparisonPlan(pair, seats[seat], panel.id, "", 1);
  const left = plan.unblind.A === link(pair.left) ? "A" : "B";
  const right = left === "A" ? "B" : "A";
  const winner = choice === "none" ? choice : choice === pair.left.key ? left : right;
  return {
    ...plan,
    voteId: `${group}-${seat}-${task}`,
    status: "completed" as const,
    createdAt: 1,
    sessionId: "s",
    metrics,
    wallMs: 1,
    result: parsePairResponse({
      winner,
      summary: "Reason",
      differences: flagged
        ? [`${winner} minor unsupported: nit`, `${winner} critical unsupported: unsafe`]
        : [],
    }),
  };
}
function report(pairs: Array<ReturnType<typeof ballot>>, minCases = 1, minReps = 1) {
  const rule = { ...q, settle: { ...q.settle, minCases, minReps } };
  return publicQuestion(evaluateQuestion(rule, [{ ...run, pairs }], catalog));
}
const rest = [ballot(0, 0, "a"), ballot(0, 1, "a"), ballot(2, 0, "b"), ballot(2, 1, "b")];

test("a veto links to the reported difference and replay respects every other matchup", () => {
  const votes = [ballot(1, 0, "a"), ballot(1, 1, "a", true)];
  const result = report([...rest, ...votes]);
  expect(result.state).toBe("No clear winner");
  const side = result.explanation!.groups[1].against;
  expect(side).toMatchObject({
    shareMet: true,
    withoutFlags: { winsMatchup: true, leadsOverall: true, winsOverall: true },
  });
  expect(side.flags).toHaveLength(1);
  const { pair, vote, difference } = side.flags[0];
  const evidence = result.quality!.groups[1].pairs[pair].votes[vote];
  expect(evidence.voteId).toBe(votes[1].voteId);
  expect(evidence.differences[difference]).toMatchObject({
    text: "unsafe",
    side: "against",
    importance: "critical",
  });
  expect(JSON.stringify(result.explanation)).not.toMatch(/unsafe|unblind|voteId|subject|peer/);
  const cleared = report([...rest, votes[0], ballot(1, 1, "a")]);
  expect(cleared.quality?.winner).toBe(id("a"));
  const split = report([ballot(0, 0, "b"), ...rest.slice(1), ...votes]);
  expect(split.explanation?.groups[0]).toMatchObject({
    splits: [0],
    arm: { tied: true, shareMet: false },
    against: { tied: true, shareMet: false },
  });
  expect(split.explanation?.groups[1].against.withoutFlags).toEqual({
    winsMatchup: true,
    leadsOverall: false,
    winsOverall: false,
  });
});

test("stale votes cannot complete a panel, create ties or add flags", () => {
  const result = report([
    ...rest,
    ballot(1, 0, "a", true),
    { ...ballot(1, 1, "none"), promptVersion: "old" },
  ]);
  expect(result.status).toBe("insufficient");
  expect(result.quality?.groups[1]).toMatchObject({ total: 1, none: 0 });
  expect(result.explanation?.groups[1]).toMatchObject({
    completePairs: 0,
    missingVotes: 3,
    missingPairs: 1,
    missingCases: 1,
    splits: [],
    arm: { flags: [] },
    against: { withoutFlags: { winsMatchup: true, leadsOverall: true, winsOverall: false } },
  });
  expect(report([]).explanation?.groups[0].arm).toMatchObject({
    flags: [],
    shareMet: null,
    tied: false,
  });
});

test("a saved vote from an extra judge counts, even on its own family, but never fills a required seat", () => {
  // The question file still says cross-family, and the judge shares every reviewer's family.
  const waiting = report([ballot(0, 0, "a"), ballot(0, 2, "a", true)]);
  expect(waiting.quality?.groups[0]).toMatchObject({
    total: 2,
    arm: { wins: 2, seriousFalseAlarms: 1 },
    progress: { completed: 0 },
    pairs: [{ complete: false, missing: [panel.judges[1]] }, {}],
  });
  const full = [ballot(0, 0, "a"), ballot(0, 1, "a")];
  const [without, withExtra] = [full, [...full, ballot(0, 2, "b")]].map(
    (votes) => report(votes).quality?.groups[0],
  );
  expect(without).toMatchObject({ total: 2, progress: { completed: 1 } });
  expect(withExtra).toMatchObject({
    total: 3,
    against: { wins: 1 },
    winner: null,
    progress: { completed: 1 },
  });
  // Without the setting the same judge is required, as every judge on a panel was before.
  const plain = { ...catalog, panels: [parsePanel({ id: "p", judges: seats })] };
  const all = evaluateQuestion(q, [{ ...run, pairs: full }], plain);
  expect(all.quality?.groups[0].pairs[0].missing).toEqual([seats[2]]);
  // Two required judges on the two other matchups, and nothing for the extra one.
  const asked = evaluateQuestion(q, [{ ...run, pairs: full }], catalog);
  expect(asked.gaps.map((g) => [g.kind, g.count])).toEqual([
    ["pairVotes", 2],
    ["pairVotes", 2],
  ]);
});

test("a panel names each judge once, as asked or as only counted", () => {
  const judge = { id: "one", model: "peer/one" };
  for (const alsoCount of [[judge], [{ ...judge, id: "other" }], [{ ...judge, model: "peer/x" }]]) {
    expect(() => parsePanel({ id: "p", judges: [judge], alsoCount })).toThrow("only counted");
  }
  expect(() => parsePanel({ id: "p", judges: [], alsoCount: [judge] })).toThrow("Empty");
});

test("extra cases remain visible but cannot fill the missing repetition", () => {
  const votes = [0, 1].flatMap((i) => [ballot(0, i, "none"), ballot(0, i, "none", false, 1)]);
  const result = report(votes, 1, 2);
  expect(result.quality?.groups[0]).toMatchObject({ none: 4, progress: { completed: 1 } });
  expect(result.explanation?.groups[0]).toMatchObject({
    completePairs: 2,
    distinctCases: 2,
    completedCases: 0,
    missingPairs: 1,
    missingCases: 0,
    splits: [],
    arm: { tied: true, shareMet: false },
  });
});

test("a meaningful flag alongside a no-preference vote cannot explain away the share shortfall", () => {
  const vote = ballot(0, 0, "a", true);
  vote.result.differences[1].importance = "meaningful";
  const result = report([vote, ballot(0, 1, "none")]);
  expect(result.explanation?.groups[0].arm).toMatchObject({
    tied: false,
    shareMet: false,
    flags: [{ importance: "meaningful" }],
    withoutFlags: { winsMatchup: false, leadsOverall: false, winsOverall: false },
  });
});
