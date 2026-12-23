import type { RunSnapshot } from "./audit.ts";
import type { ListwiseHistory } from "./listwise.ts";
import type { SavedSession } from "./lens-sessions.ts";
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

export type QuotaHold = { provider: string; createdAt: number; resetsAt?: number };
// A successful sibling is never a release. Each stop has its own reset.
export function exhaustedProviders(
  history: ReadonlyArray<
    RunSnapshot & ListwiseHistory & { readonly lensSessions?: ReadonlyArray<SavedSession> }
  >,
  releases: ReadonlyMap<string, number> = new Map(),
  now = Date.now(),
  privateHolds: ReadonlyArray<QuotaHold> = [],
) {
  const held = new Set<string>();
  function observe({ provider, createdAt, resetsAt }: QuotaHold) {
    if ((releases.get(provider) ?? -1) <= createdAt && (resetsAt === undefined || resetsAt > now)) {
      held.add(provider);
    }
  }
  privateHolds.forEach(observe);
  for (const run of history) {
    for (const record of [...(run.listwise ?? []), ...(run.lensSessions ?? [])]) {
      if (record.status === "quota_exhausted") {
        observe(record);
      }
    }
    for (const record of [...run.grades, ...(run.pairs ?? []), ...run.trials]) {
      const outcome = "outcome" in record ? record.outcome : record;
      if (outcome.status !== "quota_exhausted") {
        continue;
      }
      observe({ ...outcome, createdAt: record.createdAt ?? 0 });
      // CLI quota errors need not say which session made the call.
      if ("variantId" in record) {
        const builder = run.spec.variants.find((v) => v.id === record.variantId)?.builder;
        if (builder) {
          observe({ ...outcome, provider: providerOf(builder), createdAt: record.createdAt ?? 0 });
        }
      }
    }
  }
  return held;
}
