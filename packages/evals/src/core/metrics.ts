import type { Tokens, SessionTreeMetrics } from "./types.ts";
export type UsageRow = {
  session: string;
  toolCalls: number;
  errors: number;
  tokens?: Tokens;
  cost?: number;
  model?: string;
};
export type Pricing = Record<string, Partial<Tokens>>;
export function summarizeSessionTree(
  rows: ReadonlyArray<UsageRow>,
  pricing: Pricing,
): SessionTreeMetrics {
  const tokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
  const m = {
    tokens,
    reportedCost: 0,
    estimatedCost: 0,
    toolCalls: 0,
    subagents: Math.max(0, new Set(rows.map((r) => r.session)).size - 1),
    errors: 0,
    partial: !rows.length,
  };
  for (const row of rows) {
    m.toolCalls += row.toolCalls;
    m.errors += row.errors;
    if (row.cost && row.cost > 0) {
      m.reportedCost += row.cost;
    }
    if (!row.tokens) {
      m.partial = true;
      continue;
    }
    const rates = row.model ? pricing[row.model] : undefined;
    for (const key of ["input", "output", "reasoning", "cacheRead", "cacheWrite"] as const) {
      const count = row.tokens[key];
      if (!Number.isFinite(count)) {
        m.partial = true;
        continue;
      }
      tokens[key] += count;
      if (count && !(row.cost && row.cost > 0)) {
        const rate = rates?.[key === "reasoning" ? "output" : key];
        if (rate === undefined) {
          m.partial = true;
        } else {
          m.estimatedCost += (count * rate) / 1e6;
        }
      }
    }
  }
  return m;
}
