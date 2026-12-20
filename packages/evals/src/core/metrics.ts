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
const subscriptions = new Set(["claude-agent", "google-ai-plan", "opencode-go"]);
export function billingMode(model: string, extra: BillingConfig = new Set()) {
  const provider = providerOf(model);
  return subscriptions.has(provider) || extra.has(provider) ? "subscription" : "api";
}

function priceKey(model: string) {
  return model.split("#")[0].replace(/^google-ai-plan\//, "google/");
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
        const rate = rates?.[key === "reasoning" ? "output" : key];
        if (rate === undefined) {
          reasons.add(`Missing ${key} price for ${model}`);
        } else {
          item.estimatedCost += (count * rate) / 1e6;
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
