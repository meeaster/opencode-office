import { byJudge, findingsByJudge } from "./votes.ts";
import { subjectCosts } from "./costs.ts";
import type { Row, Criterion } from "./questions.ts";
import type { Id } from "./types.ts";

type Rule = Extract<Criterion, { kind: "reviewer_effort" }>;
export function pairedReviews(rows: Array<Row>, rule: Rule) {
  const valid = rows.filter(
    (r) =>
      (r.key === rule.arm || r.key === rule.against) &&
      r.votes.length &&
      r.votes.every(
        ({ score }) =>
          score.defects &&
          score.falseAlarms &&
          r.task.expect &&
          (r.task.expect.kind === "clean"
            ? score.defects.length === 0
            : r.task.expect.defects.every((d) => score.defects?.some((v) => v.id === d.id))),
      ),
  );
  return [...Map.groupBy(valid, (r) => r.task.id).values()].flatMap((items) => {
    const sides = [rule.arm, rule.against].map((key) => items.filter((r) => r.key === key));
    const n = Math.min(sides[0].length, sides[1].length);
    const common = new Set(
      sides[0].flatMap((r) => (sides[1].some((other) => other.run === r.run) ? [r.run] : [])),
    );
    return sides.flatMap((side) =>
      side
        .sort(
          (a, b) =>
            Number(common.has(b.run)) - Number(common.has(a.run)) || b.trial.rep - a.trial.rep,
        )
        .slice(0, n),
    );
  });
}
function mean(values: Array<number>) {
  return values.reduce((a, b) => a + b, 0) / values.length;
}
export function reviewStats(rows: Array<Row>) {
  const costs = subjectCosts(rows.map((r) => r.trial));
  const clean = rows.filter((r) => r.task.expect?.kind === "clean");
  const found = new Map<Id, Set<Id>>();
  for (const r of rows) {
    const e = r.task.expect;
    if (e?.kind !== "defects") {
      continue;
    }
    const caught = found.get(r.task.id) ?? new Set<Id>();
    for (const d of e.defects) {
      const fraction = mean(
        findingsByJudge(r.votes, (s) =>
          s.defects ? [Number(s.defects.some((x) => x.id === d.id && x.found))] : [],
        ),
      );
      if (fraction > 0.5) {
        caught.add(d.id);
      }
    }
    found.set(r.task.id, caught);
  }
  return {
    found,
    cost: costs.cost.partial ? null : costs.costPerTrial,
    score: mean(rows.map((r) => mean(byJudge(r.votes).map((v) => v.score)))),
    alarms: clean.length
      ? mean(
          clean.map((r) =>
            mean(
              findingsByJudge(r.votes, (s) =>
                s.falseAlarms
                  ? [s.falseAlarms.filter((a) => a.severity === "important").length]
                  : [],
              ),
            ),
          ),
        )
      : null,
  };
}
export function extraDefects(a: Map<Id, Set<Id>>, b: Map<Id, Set<Id>>) {
  return [...a].flatMap(([key, found]) =>
    [...found].some((d) => !b.get(key)?.has(d)) ? [key] : [],
  );
}
export function reviewDecision(rule: Rule, groups: Map<Id, Array<Row>>) {
  const a = reviewStats(groups.get(rule.arm) ?? []),
    b = reviewStats(groups.get(rule.against) ?? []);
  if (
    a.cost === null ||
    b.cost === null ||
    b.cost <= 0 ||
    a.alarms === null ||
    b.alarms === null ||
    !a.found.size ||
    !b.found.size
  ) {
    return null;
  }
  const extraCases = extraDefects(a.found, b.found).length;
  const delta = a.score - b.score;
  const pass =
    (extraCases >= rule.extraCases || delta + 1e-10 >= rule.scoreGain) &&
    a.alarms <= b.alarms &&
    a.cost <= b.cost * rule.costRatio;
  return {
    pass,
    detail: `${extraCases} extra defect cases; score Δ ${delta.toFixed(2)}; important alarms/clean ${a.alarms.toFixed(2)} vs ${b.alarms.toFixed(2)}; cost ${(a.cost / b.cost).toFixed(2)}×.`,
  };
}
