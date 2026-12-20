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

// A successful sibling is never a release. Each stop has its own reset.
export function exhaustedProviders(
  history: ReadonlyArray<RunSnapshot>,
  releases: ReadonlyMap<string, number> = new Map(),
  now = Date.now(),
) {
  const held = new Set<string>();
  for (const run of history) {
    for (const record of [...run.grades, ...(run.pairs ?? []), ...run.trials]) {
      const outcome = "outcome" in record ? record.outcome : record;
      if (outcome.status !== "quota_exhausted") {
        continue;
      }
      const { provider, resetsAt } = outcome;
      if ((releases.get(provider) ?? -1) > (record.createdAt ?? 0)) {
        continue;
      }
      if (resetsAt !== undefined && resetsAt <= now) {
        continue;
      }
      held.add(provider);
    }
  }
  return held;
}
