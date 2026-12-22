import type { SessionTreeMetrics } from "./types.ts";

export class BudgetStop extends Error {
  readonly name = "BudgetStop";
  static is(error: unknown) {
    return Error.isError(error) && error.name === "BudgetStop";
  }
}

export type Balance = { budget: number; spent: number };
export function admission(
  { budget, spent }: Balance,
  reserved: number,
  reservedUsd: number | null,
) {
  if (!reservedUsd || reservedUsd < 0 || !Number.isFinite(reservedUsd)) {
    return "unpriced";
  }
  const amount = reservedUsd;
  const total = spent + reserved + amount;
  if (!Number.isFinite(total) || total > budget + Number.EPSILON * budget * 8) {
    return "budget_stopped";
  }
  return amount;
}
export const risk =
  "OpenCode has no per-session dollar cutoff. Each in-flight request can exceed its reservation, including retries and subagents; excess cost is unbounded.";
export function spendingLimit(budget: number) {
  if (!Number.isFinite(budget) || budget <= 0) {
    throw Error("Invalid budget");
  }
  let spent = 0;
  const balance = () => ({ budget, spent });
  return {
    balance,
    beforeBundle(reservedUsd: number | null) {
      const result = admission(balance(), 0, reservedUsd);
      if (result === "unpriced") {
        throw Error("Missing request price");
      }
      if (result === "budget_stopped") {
        throw new BudgetStop(
          `Budget stop: $${spent.toFixed(4)} recorded; next request would exceed $${budget}.`,
        );
      }
    },
    // Failed judges may have lost their last usage event. Keep the whole
    // reservation charged to admission; the job still reports observed spend.
    recordFailure(metrics: SessionTreeMetrics, reservedUsd: number | null) {
      if (!metrics.partial) {
        return this.record(metrics);
      }
      if (reservedUsd === null || !(reservedUsd > 0)) {
        throw Error("Missing failed judge reservation");
      }
      spent += Math.max(reservedUsd, metrics.estimatedCost + metrics.reportedCost);
      if (!Number.isFinite(spent) || spent > budget) {
        throw new BudgetStop("Budget stop: partial judge usage exceeded guarded budget.");
      }
    },
    /** For a request whose cost can't be known: charge the reservation, then start nothing else. */
    stopUncertain(metrics: SessionTreeMetrics, reservedUsd: number | null): never {
      this.recordFailure({ ...metrics, partial: true }, reservedUsd);
      throw Error(
        "Budget error: a judge failed and its cost isn't fully known, so its whole reservation counts as spent. Inspect the run before continuing.",
      );
    },
    record(metrics: SessionTreeMetrics) {
      spent += metrics.estimatedCost + metrics.reportedCost;
      if (!Number.isFinite(spent) || metrics.partial) {
        throw Error("Budget error: incomplete cost capture. Inspect the run before continuing.");
      }
      if (spent > budget) {
        throw new BudgetStop(`Budget stop: measured $${spent.toFixed(4)} exceeds $${budget}.`);
      }
    },
  };
}
