import type { RunSnapshot } from "./audit.ts";
import { judgeCosts } from "./costs.ts";
import type { Pricing } from "./metrics.ts";
import { summarizeSessionTree } from "./metrics.ts";
import type { Variant } from "./types.ts";

type Sample = { model: string; match: string; usd: number };
export type Estimate = {
  usd: number;
  source: "observed" | "unobserved";
  uplift?: {
    from: string;
    factor: number;
    source: "matched" | "default";
    models: Array<string>;
  };
  basis?: "repriced" | "request" | "scaled-request";
};
const round = (value: number) => Math.round(value * 1e8) / 1e8;
const steps = ["minimal", "low", "medium", "high", "max"];
function level(model: string) {
  const effort = model.split("#")[1];
  return steps.indexOf(effort === "xhigh" ? "max" : effort);
}
function mean(samples: Array<Sample>) {
  return samples.reduce((sum, s) => sum + s.usd, 0) / samples.length;
}

// Compare identical workloads within each model, then weight each model equally.
function extrapolate(
  samples: Array<Sample>,
  target: string,
  price: (model: string) => number,
): Estimate | undefined {
  const [base, to] = target.split("#");
  const rank = level(target);
  if (rank < 0) {
    return;
  }
  const distance = (m: string) => Math.abs(level(m) - rank);
  const byModel = Map.groupBy(samples, (s) => s.model);
  const from = [...byModel.keys()]
    .filter((m) => m.split("#")[0] === base && level(m) >= 0)
    .sort((a, b) => distance(a) - distance(b) || level(b) - level(a))[0];
  if (!from) {
    return;
  }
  const start = from.split("#")[1];
  const ratios = [];
  for (const [model, baseline] of byModel) {
    const [name, effort] = model.split("#");
    if (effort !== start) {
      continue;
    }
    const candidate = byModel.get(`${name}#${to}`);
    if (!candidate) {
      continue;
    }
    const other = Map.groupBy(candidate, (s) => s.match);
    let a = 0,
      b = 0;
    for (const [key, items] of Map.groupBy(baseline, (s) => s.match)) {
      const paired = other.get(key);
      if (paired) {
        a += mean(items);
        b += mean(paired);
      }
    }
    if (a > 0) {
      ratios.push({ name, ratio: b / a });
    }
  }
  ratios.sort((a, b) => a.ratio - b.ratio);
  const n = ratios.length;
  const factor = n
    ? (ratios[Math.floor((n - 1) / 2)].ratio + ratios[Math.floor(n / 2)].ratio) / 2
    : 2 ** Math.max(0, rank - level(from));
  return {
    usd: price(from) * factor,
    source: "unobserved",
    uplift: {
      from,
      factor: round(factor),
      source: n ? "matched" : "default",
      models: ratios.map((r) => r.name),
    },
  };
}

export function judgePrices(runs: ReadonlyArray<RunSnapshot>) {
  const samples = runs.flatMap((r) =>
    r.grades.flatMap((g) => {
      const { cost } = judgeCosts([g]);
      if (!cost.usd || cost.partial || !g.scores.length) {
        return [];
      }
      return [
        {
          model: g.judge.model,
          usd: cost.usd,
          size: g.scores.length,
          match: JSON.stringify([
            r.runId,
            g.scores.map((s) => s.trialKey).sort(),
            g.judge.agent,
            g.answerKeyVersion,
            g.promptVersion,
            g.processRef,
          ]),
        },
      ];
    }),
  );
  const groups = Map.groupBy(samples, (s) => s.model);
  return (model: string, count: number): Estimate | undefined => {
    if (!Number.isSafeInteger(count) || count < 1) {
      throw Error("Expected a nonempty judge bundle");
    }
    const exact = groups.get(model);
    function request(history: typeof samples): Estimate {
      const same = history.filter((h) => h.size === count);
      if (same.length) {
        return { usd: mean(same), source: "observed", basis: "request" };
      }
      // With no matching bundle, split mean spend evenly between the
      // shared prompt and work proportional to the number of candidates.
      const averageSize = history.reduce((sum, h) => sum + h.size, 0) / history.length;
      return {
        usd: (mean(history) * (1 + count / averageSize)) / 2,
        source: "unobserved",
        basis: "scaled-request",
      };
    }
    if (exact) {
      return request(exact);
    }
    return extrapolate(samples, model, (from) => request(groups.get(from) ?? []).usd);
  };
}

// Model fixed review overhead separately from the marginal cost of reading the diff.
function predict(samples: Array<{ size?: number; usd: number }>, size?: number) {
  const average = samples.reduce((sum, s) => sum + s.usd, 0) / samples.length;
  if (!size) {
    return average;
  }
  const sized = samples.flatMap((s) => (s.size ? [{ x: s.size, y: s.usd }] : []));
  if (!sized.length) {
    return average;
  }
  const x = sized.reduce((n, s) => n + s.x, 0) / sized.length;
  const y = sized.reduce((n, s) => n + s.y, 0) / sized.length;
  const variance = sized.reduce((n, s) => n + (s.x - x) ** 2, 0);
  const covariance = sized.reduce((n, s) => n + (s.x - x) * (s.y - y), 0);
  const slope = variance ? Math.max(0, Math.min(y / x, covariance / variance)) : y / (2 * x);
  return y + slope * (size - x);
}
export function reviewerPrices(runs: ReadonlyArray<RunSnapshot>, pricing: Pricing = {}) {
  const history = runs.flatMap((run) =>
    run.trials.flatMap((t) => {
      const v = run.spec.variants.find((v) => v.id === t.variantId),
        c = run.spec.cases.find((c) => c.id === t.caseId);
      if (!v || !c || t.outcome.status !== "completed") {
        return [];
      }
      const m = t.outcome.metrics;
      const usd = m.reportedCost + m.estimatedCost;
      if (!(usd > 0)) {
        return [];
      }
      return [
        { v, model: v.model, match: JSON.stringify([c.id, v.axes?.skill]), size: c.size, usd, m },
      ];
    }),
  );
  return function subject(v: Variant, size?: number): Estimate | undefined {
    const exact = history.filter((h) => h.v.id === v.id && h.v.model === v.model);
    const known = exact.length ? exact : history.filter((h) => h.v.model === v.model);
    if (known.length) {
      return { usd: round(predict(known, size)), source: "observed" };
    }
    const inferred = extrapolate(history, v.model, (from) => {
      const peers = history.filter((h) => h.model === from);
      const same = peers.filter((h) => h.v.axes?.skill === v.axes?.skill);
      return predict(same.length ? same : peers, size);
    });
    if (inferred) {
      return { ...inferred, usd: round(inferred.usd) };
    }
    // With no subject samples for a model, price comparable single-session token
    // counts at its base rates. Session totals cannot identify message tiers.
    const peers = history.filter((h) => !h.m.subagents);
    const same = peers.filter((h) => v.axes?.skill && h.v.axes?.skill === v.axes.skill);
    const samples = (same.length ? same : peers).flatMap((h) => {
      const usage = summarizeSessionTree(
        [{ session: "sample", model: v.model, tokens: h.m.tokens, toolCalls: 0, errors: 0 }],
        pricing,
        undefined,
        true,
      );
      return usage.partial || !usage.estimatedCost
        ? []
        : [{ size: h.size, usd: usage.estimatedCost }];
    });
    if (samples.length) {
      return { usd: round(predict(samples, size)), source: "unobserved", basis: "repriced" };
    }
    return undefined;
  };
}
