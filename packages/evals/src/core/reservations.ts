import type { RunSnapshot } from "./audit.ts";
import type { Estimate } from "./effort-pricing.ts";
import type { Case, SessionTreeMetrics } from "./types.ts";
import { answerKeyVersion, promptVersion } from "./blind.ts";
import { historicalCase } from "./questions.ts";
import { pairVersion } from "./pairs.ts";
import { trialKey } from "./matrix.ts";
import { packetDigest } from "./identity.ts";
import { providerOf } from "./quota.ts";
import { spoiled } from "./votes.ts";

export type Quote = Estimate & { factor: number; reservedUsd: number };
type Sample = { model: string; group: string; usd: number; current: boolean; at: number };
function cost(m?: SessionTreeMetrics | null) {
  return !m || m.partial ? 0 : m.reportedCost + m.estimatedCost;
}
function ratio(group: Array<Sample>) {
  if (!group.length) {
    return 1;
  }
  return (
    (Math.max(...group.map((s) => s.usd)) * group.length) / group.reduce((n, s) => n + s.usd, 0)
  );
}

export function quotes(runs: ReadonlyArray<RunSnapshot>, cases: ReadonlyArray<Case>) {
  const reviews: Array<Sample> = [],
    grades: Array<Sample> = [],
    pairs: Array<Sample> = [];
  const digests = new Map<string, string>();
  for (const r of runs) {
    for (const t of r.trials) {
      if (t.reviewDigest) {
        digests.set(`${r.runId}/${trialKey(t)}`, t.reviewDigest);
      }
    }
  }
  for (const r of runs) {
    const local = new Map<string, string>();
    for (const t of r.trials) {
      if (t.reviewDigest) {
        local.set(trialKey(t), t.reviewDigest);
      }
      const variant = r.spec.variants.find((v) => v.id === t.variantId);
      const model = variant?.builder ? undefined : variant?.model;
      const usd = cost(t.outcome.metrics);
      if (model && usd > 0 && t.outcome.status === "completed") {
        reviews.push({ model, group: t.caseId, usd, current: true, at: t.createdAt ?? 0 });
      }
    }
    for (const g of [...r.grades, ...(r.pairs ?? [])]) {
      const usd = cost(g.metrics);
      if (g.status !== "completed" || !usd) {
        continue;
      }
      const pair = "result" in g;
      const key = Object.values(g.unblind)[0]?.split("/").at(-1);
      const original = r.spec.cases.find((c) => key?.startsWith(c.id + "__"));
      const task = original && historicalCase(original, cases);
      const current =
        !!task &&
        !spoiled(g) &&
        g.promptVersion === (pair ? pairVersion(task) : promptVersion(task.rubric)) &&
        g.answerKeyVersion === answerKeyVersion(task.expect) &&
        g.packetDigest === packetDigest(task, g.unblind, pair ? digests : local, g);
      (pair ? pairs : grades).push({
        model: g.judge.model,
        group: g.promptVersion + ":" + Object.keys(g.unblind).length,
        usd,
        current,
        at: g.createdAt ?? 0,
      });
    }
  }
  function quote(
    samples: Array<Sample>,
    model: string,
    group: string,
    base?: Estimate,
  ): Quote | undefined {
    const history = samples.filter((s) => s.model === model);
    const eligible = history.filter((s) => s.current).sort((a, b) => b.at - a.at);
    const matched = eligible.filter((s) => s.group === group);
    const recent = eligible.slice(0, 30);
    const preferred = matched.length ? matched : recent;
    const observed =
      samples !== reviews &&
      (matched.length || samples === pairs
        ? preferred
        : preferred.filter((s) => s.group.split(":")[1] === group.split(":")[1]));
    const point: Estimate | undefined =
      observed && observed.length
        ? {
            source: "observed",
            basis: samples === pairs ? "pair-request" : "request",
            usd: observed.reduce((n, s) => n + s.usd, 0) / observed.length,
          }
        : base;
    if (!point || !Number.isFinite(point.usd) || point.usd <= 0) {
      return;
    }
    const pool = recent.length ? recent : history;
    const factor =
      matched.length >= 5
        ? Math.max(1, ratio(matched))
        : Math.max(
            pool.length >= 5 && recent.length && point.source === "observed" ? 1 : 2,
            ratio(pool),
          );
    const reservedUsd = point.usd * factor;
    if (Number.isFinite(reservedUsd) && reservedUsd >= point.usd) {
      return { ...point, factor, reservedUsd };
    }
  }
  return {
    review: (model: string, task: Case, base?: Estimate) => quote(reviews, model, task.id, base),
    judge: (model: string, count: number, pair: boolean, version: string, base?: Estimate) =>
      quote(pair ? pairs : grades, model, version + ":" + count, base),
  };
}
export type Charge = { kind: "review" | "judge"; model: string; quote: Quote };
export type Capacity = { reviews: number; provider: (provider: string) => number };
export function reservation(items: Array<Charge>, capacity: Capacity) {
  const total = items.reduce((n, c) => n + c.quote.usd, 0);
  const extra = (c: Charge) => c.quote.reservedUsd - c.quote.usd;
  const groups = Map.groupBy(items, (c) => providerOf(c.model));
  const byKind = (kind: Charge["kind"]) =>
    [...groups]
      .flatMap(([provider, charges]) =>
        charges
          .filter((c) => c.kind === kind)
          .map(extra)
          .sort((a, b) => b - a)
          .slice(0, capacity.provider(provider)),
      )
      .sort((a, b) => b - a)
      .slice(0, kind === "review" ? capacity.reviews : Infinity)
      .reduce((a, b) => a + b, 0);
  // Review and judge stages do not overlap. Bootstrap plans run serially.
  return (
    total +
    (items.some((c) => c.quote.basis === "bootstrap")
      ? Math.max(0, ...items.map(extra))
      : Math.max(byKind("review"), byKind("judge")))
  );
}
