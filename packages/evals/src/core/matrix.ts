import type { Cell, Id } from "./types.ts";
export function trialKey(c: Cell) {
  return `${c.caseId}__${c.variantId}__rep-${c.rep}`;
}
export function planMatrix(
  cases: ReadonlyArray<{ id: Id }>,
  variants: ReadonlyArray<{ id: Id }>,
  reps: number,
  existingTrials: ReadonlyArray<Cell>,
  filter: { caseId?: Id; variantId?: Id } = {},
) {
  const done = new Set(existingTrials.map(trialKey));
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
