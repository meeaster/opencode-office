import type { RunSnapshot } from "./audit.ts";
import type { GradeRecord, Trial } from "./types.ts";

export function providerOf(model: string) {
  return model.split("/")[0];
}

export function providerLimits() {
  const stops = new Map<string, string>();
  return {
    stops,
    block: (model: string) => {
      const provider = providerOf(model);
      if (!stops.has(provider)) {
        stops.set(provider, model);
      }
    },
  };
}

export function quotaCounts(trials: ReadonlyArray<Trial>, grades: ReadonlyArray<GradeRecord>) {
  const blocked = grades.filter((g) => g.status === "quota_exhausted");
  return {
    quotaExhausted: trials.filter((t) => t.outcome.status === "quota_exhausted").length,
    quotaExhaustedGrades: blocked.length,
    quotaExhaustedVotes: blocked.reduce((n, g) => n + Object.keys(g.unblind).length, 0),
  };
}

// A later recorded success can establish availability again. Ignore
// unrelated failures; equal timestamps conservatively retain the stop.
export function exhaustedProviders(history: ReadonlyArray<RunSnapshot>) {
  const latest = new Map<string, { at: number; blocked: boolean }>();
  function record(model: string, createdAt: number | undefined | null, blocked: boolean) {
    const provider = providerOf(model),
      at = createdAt ?? 0,
      prior = latest.get(provider);
    if (!prior || at > prior.at || (at === prior.at && blocked)) {
      latest.set(provider, { at, blocked });
    }
  }
  for (const run of history) {
    for (const g of [...run.grades, ...(run.pairs ?? [])]) {
      record(g.judge.model, g.createdAt, g.status === "quota_exhausted");
    }
    for (const t of run.trials) {
      if (t.outcome.status === "quota_exhausted") {
        record(t.outcome.model, t.createdAt, true);
      }
      if (t.outcome.status === "completed") {
        const variant = run.spec.variants.find((v) => v.id === t.variantId);
        if (variant) {
          record(variant.model, t.createdAt, false);
        }
      }
    }
  }
  return new Set([...latest].flatMap(([key, value]) => (value.blocked ? [key] : [])));
}
