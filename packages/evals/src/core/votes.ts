import type { GradeRecord, Judge, Panel, Id, Score } from "./types.ts";

export function judgeKey(j: Judge) {
  return JSON.stringify([j.model, j.agent]);
}
export function judgeSet(panels: ReadonlyArray<Panel>, ids: ReadonlyArray<Id>) {
  return new Map(
    panels
      .filter((p) => ids.includes(p.id))
      .flatMap((p) => p.judges.map((j) => [judgeKey(j), j] as const)),
  );
}
export function reportPanels(
  grades: ReadonlyArray<GradeRecord>,
  definitions: ReadonlyArray<Panel> = [],
) {
  const panels = new Map(definitions.map((p) => [p.id, p]));
  for (const [id, records] of Map.groupBy(grades, (g) => g.panel)) {
    if (!panels.has(id)) {
      panels.set(id, { id, judges: records.map((g) => g.judge) });
    }
  }
  const present = new Set(grades.map((g) => judgeKey(g.judge)));
  return [...panels.values()]
    .filter((p) => p.judges.some((j) => present.has(judgeKey(j))))
    .sort((a, b) => a.id.localeCompare(b.id));
}
export type Vote = { draw?: number; grade: GradeRecord; score: Score };
export function trialVotes(grades: ReadonlyArray<GradeRecord>) {
  return Map.groupBy(
    grades.flatMap((grade) => grade.scores.map((score) => ({ grade, score }))),
    (v) => v.score.trialKey,
  );
}
export function byJudge(votes: ReadonlyArray<Vote>) {
  return [...Map.groupBy(votes, (v) => v.draw ?? judgeKey(v.grade.judge)).values()].map((group) => {
    const scores = group.map((v) => v.score.score);
    return {
      judge: group[0].grade.judge.model,
      key: judgeKey(group[0].grade.judge),
      group,
      scores,
      score: average(scores),
    };
  });
}
function average(values: Array<number>) {
  return values.reduce((a, b) => a + b, 0) / values.length;
}
// Preserve the denominator (e.g. one observation per defect) after averaging repeats.
export function findingsByJudge(
  votes: ReadonlyArray<Vote>,
  values: (score: Score) => Array<number>,
) {
  return byJudge(votes).flatMap(({ group }) => {
    const rows = group.map((v) => values(v.score)).filter((a) => a.length);
    return rows[0]?.map((_, i) => average(rows.map((a) => a[i]))) ?? [];
  });
}
