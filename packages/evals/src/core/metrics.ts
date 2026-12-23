import type { Tokens, SessionTreeMetrics, ModelUsage } from "./types.ts";
import { providerOf } from "./quota.ts";

export type UsageRow = {
  session: string;
  toolCalls: number;
  errors: number;
  tokens?: Tokens;
  cost?: number;
  model?: string;
};
type Rate = Partial<Tokens>;
export type Pricing = Record<
  string,
  Rate & { context?: number; tiers?: Array<{ above: number; rates: Rate }> }
>;
export type BillingConfig = ReadonlySet<string>;
/** Evals signs in to Claude Code only with a subscription. */
export const isClaudeCode = (model: string) => providerOf(model) === "claude-agent";
export function billingMode(model: string, extra: BillingConfig = new Set()) {
  return isClaudeCode(model) || extra.has(providerOf(model)) ? "subscription" : "api";
}

/** What Claude charges to write to its cache, in multiples of the input price. */
const cacheWritePrice = { short: 1.25, hour: 2 };
export type CacheLifetimes = { short: number; hour: number };
/** Reprice cache writes that were assumed to last an hour, once the real lifetimes are known. */
export function withCacheLifetimes(
  metrics: SessionTreeMetrics,
  lifetimes: CacheLifetimes | ReadonlyMap<string, CacheLifetimes>,
): SessionTreeMetrics {
  if ("short" in lifetimes && !(lifetimes.short + lifetimes.hour)) {
    return metrics;
  }
  const byModel = metrics.byModel.map((m): ModelUsage => {
    if (m.cacheLifetime !== "assumed" || m.cacheWriteUsd === undefined) {
      return m;
    }
    const observed = "short" in lifetimes ? lifetimes : lifetimes.get(m.model);
    if (!observed || !(observed.short + observed.hour)) {
      return m;
    }
    const { short, hour } = observed;
    const share =
      (short * cacheWritePrice.short + hour * cacheWritePrice.hour) /
      ((short + hour) * cacheWritePrice.hour);
    const cacheWriteUsd = m.cacheWriteUsd * share;
    return {
      ...m,
      cacheLifetime: "recorded",
      cacheWriteUsd,
      estimatedCost: m.estimatedCost - m.cacheWriteUsd + cacheWriteUsd,
    };
  });
  return { ...metrics, byModel, estimatedCost: total(byModel) };
}
const total = (byModel: ReadonlyArray<ModelUsage>) =>
  byModel.reduce((n, m) => n + m.estimatedCost, 0);

// Cache reads cost one of these shares of the input price, depending on the Claude version.
const cacheReadPrices = [0.05, 0.1, 0.025];
/**
 * Older records priced every cache write of Claude Code for five minutes, but it asks for an
 * hour. The input price they used follows from the record itself: output costs five times as
 * much, and only one list price, a multiple of ten cents, gives the recorded total.
 */
export function correctClaudeCosts(metrics: SessionTreeMetrics): SessionTreeMetrics {
  const unknown: Array<string> = [];
  const byModel = metrics.byModel.map((item): ModelUsage => {
    if (!isClaudeCode(item.model)) {
      return item;
    }
    const m: ModelUsage = { ...item, billing: "subscription" };
    const t = m.tokens;
    if (m.cacheLifetime || !t.cacheWrite || !m.estimatedCost) {
      return m;
    }
    const input = cacheReadPrices
      .map(
        (read) =>
          (m.estimatedCost * 1e6) /
          (t.input +
            5 * (t.output + t.reasoning) +
            read * t.cacheRead +
            cacheWritePrice.short * t.cacheWrite),
      )
      .find((usd) => Math.abs(usd * 10 - Math.round(usd * 10)) < 1e-6);
    if (!input) {
      unknown.push(`Cache writes priced for five minutes for ${m.model}`);
      return m;
    }
    const usd = (price: number) => (t.cacheWrite * input * price) / 1e6;
    return {
      ...m,
      cacheLifetime: "assumed",
      cacheWriteUsd: usd(cacheWritePrice.hour),
      estimatedCost: m.estimatedCost + usd(cacheWritePrice.hour - cacheWritePrice.short),
    };
  });
  const changed = byModel.some((m, i) => m.estimatedCost !== metrics.byModel[i].estimatedCost);
  return {
    ...metrics,
    byModel,
    estimatedCost: changed ? total(byModel) : metrics.estimatedCost,
    partial: metrics.partial || unknown.length > 0,
    partialReasons: [...new Set([...metrics.partialReasons, ...unknown])],
  };
}

function priceKey(model: string) {
  return model.split("#")[0];
}
const emptyTokens = () => ({ input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 });
export function summarizeSessionTree(
  rows: ReadonlyArray<UsageRow>,
  pricing: Pricing,
  extra?: BillingConfig,
  baseOnly = false,
): SessionTreeMetrics {
  const tokens = emptyTokens();
  const usage = new Map<string, ModelUsage>();
  const reasons = new Set<string>();
  if (!rows.length) {
    reasons.add("Session history unavailable");
  }
  let toolCalls = 0,
    errors = 0;
  for (const row of rows) {
    toolCalls += row.toolCalls;
    errors += row.errors;
    const model = row.model ?? "unknown";
    const item = usage.get(model) ?? {
      model,
      billing: billingMode(model, extra),
      tokens: emptyTokens(),
      reportedCost: 0,
      estimatedCost: 0,
    };
    usage.set(model, item);
    const reported = row.cost ?? 0;
    if (reported > 0) {
      item.reportedCost += reported;
    }
    if (!row.tokens) {
      reasons.add(`Missing usage for ${model}`);
      continue;
    }
    const base = pricing[priceKey(model)];
    const context = row.tokens.input + row.tokens.cacheRead + row.tokens.cacheWrite;
    const rates = baseOnly
      ? base
      : (base?.tiers?.findLast((t) => context > t.above)?.rates ?? base);
    for (const key of ["input", "output", "reasoning", "cacheRead", "cacheWrite"] as const) {
      const count = row.tokens[key];
      if (!Number.isFinite(count)) {
        reasons.add(`Missing usage for ${model}`);
        continue;
      }
      tokens[key] += count;
      item.tokens[key] += count;
      if (count && reported <= 0) {
        const listed = rates?.[key === "reasoning" ? "output" : key];
        // The list price is for five minutes. Claude Code keeps its cache for an hour.
        const kept = key === "cacheWrite" && isClaudeCode(model) && rates?.input !== undefined;
        const rate = kept ? (rates?.input ?? 0) * cacheWritePrice.hour : listed;
        if (rate === undefined) {
          reasons.add(`Missing ${key} price for ${model}`);
        } else {
          item.estimatedCost += (count * rate) / 1e6;
          if (kept) {
            item.cacheLifetime = "assumed";
            item.cacheWriteUsd = (item.cacheWriteUsd ?? 0) + (count * rate) / 1e6;
          }
        }
      }
    }
  }
  const byModel = [...usage.values()];
  return {
    tokens,
    byModel,
    toolCalls,
    errors,
    reportedCost: byModel.reduce((n, m) => n + m.reportedCost, 0),
    estimatedCost: byModel.reduce((n, m) => n + m.estimatedCost, 0),
    subagents: Math.max(0, new Set(rows.map((r) => r.session)).size - 1),
    partial: reasons.size > 0,
    partialReasons: [...reasons],
  };
}
