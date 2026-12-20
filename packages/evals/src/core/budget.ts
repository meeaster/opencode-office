import type { RunSnapshot } from "./audit.ts";
import type { SessionTreeMetrics } from "./types.ts";

export class BudgetStop extends Error {
  readonly name = "BudgetStop";
  static is(error: unknown) {
    return Error.isError(error) && error.name === "BudgetStop";
  }
}

// Freeze one multiplier for the plan. Additive reservations then cost the
// same whether admitted as a group or dispatched in any provider order.
export function guardFactor(history: ReadonlyArray<RunSnapshot>) {
  const groups = new Map<string, { peak: number; total: number; n: number }>();
  function add(key: string, metrics?: SessionTreeMetrics | null) {
    if (!metrics || metrics.partial) {
      return;
    }
    const usd = metrics.reportedCost + metrics.estimatedCost;
    if (!(usd > 0)) {
      return;
    }
    const g = groups.get(key) ?? { peak: 0, total: 0, n: 0 };
    g.peak = Math.max(g.peak, usd);
    g.total += usd;
    g.n++;
    groups.set(key, g);
  }
  for (const r of history) {
    for (const t of r.trials) {
      const model = r.spec.variants.find((v) => v.id === t.variantId)?.model;
      if (model) {
        add(JSON.stringify(["review", r.spec.eval, model, t.caseId]), t.outcome.metrics);
      }
    }
    for (const g of r.grades) {
      add(JSON.stringify(["grade", r.spec.eval, g.judge.model, g.scores.length]), g.metrics);
    }
    for (const p of r.pairs ?? []) {
      add(JSON.stringify(["pair", r.spec.eval, p.judge.model]), p.metrics);
    }
  }
  let factor = 2;
  for (const g of groups.values()) {
    factor = Math.max(factor, (g.peak * g.n) / g.total);
  }
  return factor;
}
export type Balance = { budget: number; spent: number; factor: number };
export function admission(
  { budget, spent, factor }: Balance,
  reserved: number,
  estimate: number | null,
) {
  if (!estimate || estimate < 0 || !Number.isFinite(estimate)) {
    return "unpriced";
  }
  const amount = estimate * factor;
  const total = spent + reserved + amount;
  if (!Number.isFinite(total) || total > budget + Number.EPSILON * budget * 8) {
    return "budget_stopped";
  }
  return amount;
}
export const risk =
  "OpenCode has no per-session dollar cutoff. Each in-flight request can exceed its reservation, including retries and subagents; excess cost is unbounded.";
export function spendingLimit(budget: number, factor = guardFactor([])) {
  if (!Number.isFinite(budget) || budget <= 0 || !Number.isFinite(factor) || factor < 2) {
    throw Error("Invalid budget or guard");
  }
  let spent = 0;
  const balance = () => ({ budget, spent, factor });
  return {
    balance,
    beforeBundle(estimate: number | null) {
      const result = admission(balance(), 0, estimate);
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
    recordFailure(metrics: SessionTreeMetrics, estimate: number | null) {
      if (!metrics.partial) {
        return this.record(metrics);
      }
      if (estimate === null || !(estimate > 0)) {
        throw Error("Missing failed judge reservation");
      }
      spent += Math.max(estimate * factor, metrics.estimatedCost + metrics.reportedCost);
      if (!Number.isFinite(spent) || spent > budget) {
        throw new BudgetStop("Budget stop: partial judge usage exceeded guarded budget.");
      }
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
