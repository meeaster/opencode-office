import type { Case, Trial, Score, Id } from "./types.ts";

type Observation = { trial: Trial; task?: Case; votes: Array<{ score: Score }> };

// Test the answer key saved with each trial, never a later amendment.
export function recallSaturated(rows: ReadonlyArray<Observation>) {
  const variants = new Set<Id>();
  for (const row of rows) {
    const e = row.task?.expect;
    if (
      e?.kind !== "defects" ||
      !e.defects.length ||
      !row.votes.length ||
      row.trial.outcome.status !== "completed"
    ) {
      return false;
    }
    for (const { score } of row.votes) {
      if (
        score.defects?.length !== e.defects.length ||
        !e.defects.every((d) => score.defects?.some((x) => x.id === d.id && x.found))
      ) {
        return false;
      }
    }
    variants.add(row.trial.variantId);
  }
  return variants.size >= 2;
}
