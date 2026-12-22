import type { RunSnapshot } from "./audit.ts";
import type { RunSpec, Trial } from "./types.ts";
import type { Cell, Id, TrialOutcome } from "./types.ts";
export function trialKey(c: Cell) {
  return `${c.caseId}__${c.variantId}__rep-${c.rep}`;
}
function resumable(outcome?: TrialOutcome, build = false) {
  return (
    outcome?.status === "quota_exhausted" ||
    (outcome?.status === "failed" &&
      (outcome.reason === "interrupted" ||
        // A fault of the runner leaves no build to judge, and may have been paid for.
        (build && outcome.reason === "runner_error")))
  );
}
export function planMatrix(
  cases: ReadonlyArray<{ id: Id }>,
  variants: ReadonlyArray<{ id: Id }>,
  reps: number,
  existingTrials: ReadonlyArray<Cell & { outcome?: TrialOutcome }>,
  filter: { caseId?: Id; variantId?: Id } = {},
) {
  const done = new Set(existingTrials.flatMap((t) => (resumable(t.outcome) ? [] : [trialKey(t)])));
  const cells: Array<Cell> = [];
  for (const { id: caseId } of cases) {
    for (let rep = 1; rep <= reps; rep++) {
      for (const { id: variantId } of variants) {
        if (
          (filter.caseId && filter.caseId !== caseId) ||
          (filter.variantId && filter.variantId !== variantId)
        ) {
          continue;
        }
        const cell = { caseId, variantId, rep };
        if (!done.has(trialKey(cell))) {
          cells.push(cell);
        }
      }
    }
  }
  return cells;
}

export function nextReps(runs: ReadonlyArray<RunSnapshot>) {
  const max = new Map<string, number>();
  for (const run of runs) {
    for (const c of [...run.spec.cells, ...run.trials]) {
      const key = `${c.caseId}/${c.variantId}`;
      max.set(key, Math.max(c.rep, max.get(key) ?? 0));
    }
  }
  return (caseId: Id, variantId: Id) => (max.get(`${caseId}/${variantId}`) ?? 0) + 1;
}
export function pendingCells(
  spec: RunSpec,
  existing: ReadonlyArray<Trial>,
  filter: { case?: string; variant?: string },
) {
  const builds = new Set(spec.cases.flatMap((c) => (c.build ? [c.id] : [])));
  const done = new Set(
    existing.flatMap((t) => (resumable(t.outcome, builds.has(t.caseId)) ? [] : [trialKey(t)])),
  );
  return spec.cells.filter(
    (c) =>
      (!filter.case || c.caseId === filter.case) &&
      (!filter.variant || c.variantId === filter.variant) &&
      !done.has(trialKey(c)),
  );
}
