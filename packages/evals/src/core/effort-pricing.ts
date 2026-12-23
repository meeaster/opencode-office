import type { RunSnapshot } from "./audit.ts";
import { judgeCosts } from "./costs.ts";
import type { Pricing } from "./metrics.ts";
import { summarizeSessionTree } from "./metrics.ts";
import type { Case, Variant } from "./types.ts";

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
  ratios?: Array<{ model: string; factor: number }>;
  repriced?: boolean;
  basis?:
    | "orchestrated"
    | "bootstrap"
    | "same-case"
    | "case-effort"
    | "case-model"
    | "case-size"
    | "global"
    | "pair-uncached-peak"
    | "lens-session"
    | "pair-proxy"
    | "pair-request"
    | "request"
    | "scaled-request";
};
const round = (value: number) => Math.round(value * 1e8) / 1e8;
const steps = ["minimal", "low", "medium", "high", "max"];
function level(model: string) {
  const effort = model.split("#")[1];
  return steps.indexOf(effort === "xhigh" ? "max" : effort);
}
function mean(samples: Array<{ usd: number }>) {
  return samples.reduce((sum, s) => sum + s.usd, 0) / samples.length;
}

function matchedRatio(baseline: Array<Sample>, candidate: Array<Sample>) {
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
  return a > 0 ? b / a : undefined;
}
// Compare identical workloads within each model, then weight each model equally.
function extrapolate(
  samples: Array<Sample>,
  target: string,
  price: (model: string) => number,
  anchors?: ReadonlySet<string>,
): Estimate | undefined {
  const [base, to] = target.split("#");
  const rank = level(target);
  if (rank < 0) {
    return;
  }
  const distance = (m: string) => Math.abs(level(m) - rank);
  const byModel = Map.groupBy(samples, (s) => s.model);
  const from = [...byModel.keys()]
    .filter((m) => (!anchors || anchors.has(m)) && m.split("#")[0] === base && level(m) >= 0)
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
    const ratio = matchedRatio(baseline, candidate);
    if (ratio) {
      ratios.push({ name, ratio });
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

// Assume a cold cache and retain the most expensive peer workload.
function coldPairEstimate(
  runs: ReadonlyArray<RunSnapshot>,
  model: string,
  pricing: Pricing,
): Estimate | undefined {
  const [name, effort] = model.split("#");
  if (!effort || !pricing[name]) {
    return;
  }
  const provider = name.split("/")[0];
  let peak = 0;
  for (const run of runs) {
    for (const p of run.pairs ?? []) {
      if (
        p.status !== "completed" ||
        p.metrics.partial ||
        p.metrics.subagents ||
        !p.judge.model.startsWith(provider + "/") ||
        p.judge.model.split("#")[1] !== effort
      ) {
        continue;
      }
      const { input, cacheRead, cacheWrite, output, reasoning } = p.metrics.tokens;
      const cost = summarizeSessionTree(
        [
          {
            model,
            session: p.sessionId,
            toolCalls: 0,
            errors: 0,
            tokens: {
              input: input + cacheRead + cacheWrite,
              cacheRead: 0,
              cacheWrite: 0,
              output,
              reasoning,
            },
          },
        ],
        pricing,
      );
      if (cost.partial) {
        return;
      }
      peak = Math.max(peak, cost.estimatedCost);
    }
  }
  return peak > 0
    ? { usd: peak, source: "unobserved", basis: "pair-uncached-peak", repriced: true }
    : undefined;
}
export function judgePrices(
  runs: ReadonlyArray<RunSnapshot>,
  measure: "usd" | "seconds" = "usd",
  peakRates?: Pricing,
) {
  const samples = runs.flatMap((r) =>
    r.grades.flatMap((g) => {
      const cost =
        measure === "seconds"
          ? { usd: (g.wallMs ?? 0) / 1000, partial: false }
          : judgeCosts([g]).cost;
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
  return function quote(model: string, count: number, pair = false): Estimate | undefined {
    if (pair) {
      const observed = runs
        .flatMap((r) => r.pairs ?? [])
        .flatMap((p) =>
          p.status === "completed" &&
          p.judge.model === model &&
          (measure === "seconds" || !p.metrics.partial)
            ? [
                {
                  usd:
                    measure === "seconds"
                      ? p.wallMs / 1000
                      : p.metrics.reportedCost + p.metrics.estimatedCost,
                },
              ]
            : [],
        )
        .filter((p) => p.usd > 0);
      if (observed.length) {
        return { usd: mean(observed), source: "observed", basis: "pair-request" };
      }
      const proxy = quote(model, 2);
      if (proxy) {
        return { ...proxy, source: "unobserved", basis: "pair-proxy" };
      }
      return measure === "usd" && peakRates ? coldPairEstimate(runs, model, peakRates) : undefined;
    }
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
export function reviewerPrices(
  runs: ReadonlyArray<RunSnapshot>,
  pricing: Pricing = {},
  measure: "usd" | "seconds" = "usd",
) {
  const history = runs.flatMap((run) =>
    run.trials.flatMap((t) => {
      const v = run.spec.variants.find((v) => v.id === t.variantId),
        c = run.spec.cases.find((c) => c.id === t.caseId);
      if (!v || v.builder || !c || t.outcome.status !== "completed") {
        return [];
      }
      const m = t.outcome.metrics;
      const usd =
        measure === "seconds" ? t.outcome.wallMs / 1000 : m.reportedCost + m.estimatedCost;
      if (!(usd > 0)) {
        return [];
      }
      return [
        {
          v,
          caseId: c.id,
          model: v.model,
          match: JSON.stringify([c.id, v.axes?.skill]),
          size: c.size,
          usd,
          m,
        },
      ];
    }),
  );
  type Reviews = typeof history;
  function comparable(rows: Reviews, v: Variant) {
    const same = rows.filter((h) => h.v.axes?.skill === v.axes?.skill);
    return same.length ? same : rows;
  }
  return function subject(v: Variant, task?: Pick<Case, "id" | "size">): Estimate | undefined {
    if (v.builder) {
      const solo = { ...v, builder: undefined };
      const a = subject(solo, task),
        b = subject({ ...solo, model: v.builder }, task);
      return a && b
        ? { usd: a.usd + b.usd, source: "unobserved", basis: "orchestrated" }
        : undefined;
    }
    const size = task?.size;
    const known = history.filter((h) => h.model === v.model);
    const local = history.filter((h) => h.caseId === task?.id);
    const same = local.filter((h) => h.model === v.model);
    if (same.length) {
      return { usd: round(mean(comparable(same, v))), source: "observed", basis: "same-case" };
    }
    const effort = extrapolate(
      history,
      v.model,
      (from) =>
        mean(
          comparable(
            local.filter((h) => h.model === from),
            v,
          ),
        ),
      new Set(local.map((h) => h.model)),
    );
    if (effort && (effort.uplift?.source === "matched" || !known.length)) {
      return { ...effort, usd: round(effort.usd), basis: "case-effort" };
    }
    // Each peer contributes once, regardless of the number of repetitions.
    const peers = [];
    for (const [model, rows] of Map.groupBy(local, (h) => h.model)) {
      if (model.split("#")[0] === v.model.split("#")[0]) {
        continue;
      }
      const factor = matchedRatio(
        history.filter((h) => h.model === model),
        known,
      );
      if (factor) {
        peers.push({ model, factor, usd: mean(comparable(rows, v)) * factor });
      }
    }
    if (peers.length) {
      return {
        usd: round(mean(peers)),
        source: "unobserved",
        basis: "case-model",
        ratios: peers.map(({ model, factor }) => ({ model, factor: round(factor) })),
      };
    }
    function basis(rows: Array<{ size?: number }>) {
      return size && rows.some((h) => h.size) ? "case-size" : "global";
    }
    function scaled(
      rows: Array<{ size?: number; usd: number }>,
      source: Estimate["source"],
    ): Estimate {
      return { usd: round(predict(rows, size)), source, basis: basis(rows) };
    }
    if (known.length) {
      const exact = known.filter((h) => h.v.id === v.id);
      const preferred = exact.length ? exact : comparable(known, v);
      return scaled(size && !preferred.some((h) => h.size) ? known : preferred, "observed");
    }
    const inferred = extrapolate(history, v.model, (from) =>
      predict(
        comparable(
          history.filter((h) => h.model === from),
          v,
        ),
        size,
      ),
    );
    if (inferred) {
      const rows = comparable(
        history.filter((h) => h.model === inferred.uplift?.from),
        v,
      );
      return { ...inferred, basis: basis(rows), usd: round(inferred.usd) };
    }
    if (measure === "seconds") {
      return undefined;
    }
    // Session totals cannot identify message tiers or separate subagent rates.
    const samples = comparable(
      history.filter((h) => !h.m.subagents),
      v,
    ).flatMap((h) => {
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
      return { ...scaled(samples, "unobserved"), repriced: true };
    }
    return undefined;
  };
}
