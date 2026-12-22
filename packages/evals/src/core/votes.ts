import { wrongModel } from "./builds.ts";
import type { GradePlan, GradeRecord, SessionTreeMetrics, Judge, Panel, Score } from "./types.ts";

export function judgeKey(j: Judge) {
  return JSON.stringify([j.model, j.agent]);
}
const distinct = (judges: ReadonlyArray<Judge>) => [
  ...new Map(judges.map((j) => [judgeKey(j), j])).values(),
];
/** The judges to ask. */
export const requiredJudges = (...panels: ReadonlyArray<Panel>) =>
  distinct(panels.flatMap((p) => p.judges));
/** The judges whose votes count, whichever model family they come from. */
export const countedJudges = (...panels: ReadonlyArray<Panel>) =>
  distinct(panels.flatMap((p) => [...p.judges, ...(p.alsoCount ?? [])]));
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
    .filter((p) => countedJudges(p).some((j) => present.has(judgeKey(j))))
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

type Recorded = GradePlan & {
  status: string;
  metrics?: SessionTreeMetrics | null;
  createdAt?: number | null;
};
/** Why a finished vote can never count, whatever it was asked. */
export function spoiled({ metrics, answered }: Pick<Recorded, "metrics" | "answered">) {
  return metrics?.toolCalls ? "judge-used-tools" : wrongModel(answered) ? "wrong-model" : undefined;
}
export function exclusion(
  record: Recorded,
  target: Pick<
    GradePlan,
    "judge" | "answerKeyVersion" | "promptVersion" | "processRef" | "packetDigest"
  >,
) {
  if (record.status !== "completed") {
    return "not-completed";
  }
  const spoilt = spoiled(record);
  if (spoilt) {
    return spoilt;
  }
  if (judgeKey(record.judge) !== judgeKey(target.judge)) {
    return "judge";
  }
  if (record.answerKeyVersion !== target.answerKeyVersion) {
    return "answer-key";
  }
  if (record.promptVersion !== target.promptVersion) {
    return "prompt";
  }
  if (record.processRef !== target.processRef) {
    return "process";
  }
  if (record.packetDigest !== target.packetDigest) {
    return "packet";
  }
}
export function latestVotes<T>(items: ReadonlyArray<T>, record: (item: T) => Recorded) {
  const latest = new Map<string, T>();
  for (const item of items) {
    const vote = record(item);
    const key = JSON.stringify([judgeKey(vote.judge), vote.draw]);
    const old = latest.get(key);
    if (!old || (record(old).createdAt ?? 0) <= (vote.createdAt ?? 0)) {
      latest.set(key, item);
    }
  }
  return [...latest.values()];
}
