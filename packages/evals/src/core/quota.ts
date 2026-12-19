import type { GradeRecord, Trial } from "./types.ts";

export function providerOf(model: string) {
  return model.split("/")[0];
}

export type QuotaStop = { model: string; skipped: number };
// Shared by all workers in one CLI invocation. A fresh invocation starts unblocked.
export function providerLimits() {
  const stops = new Map<string, QuotaStop>();
  return {
    stops,
    block: (model: string) => {
      const provider = providerOf(model);
      if (!stops.has(provider)) {
        stops.set(provider, { model, skipped: 0 });
      }
    },
    skip(model: string, count = 1) {
      const stop = stops.get(providerOf(model));
      if (!stop) {
        return false;
      }
      stop.skipped += count;
      return true;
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
