import { trialKey } from "./matrix.ts";
import type { Trial, Check, GradeRecord } from "./types.ts";
function stats(values: Array<number>) {
  if (!values.length) {
    return null;
  }
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  return { n: values.length, mean, min: Math.min(...values), max: Math.max(...values) };
}
export function aggregateRun(
  trials: Array<Trial>,
  checks: Array<Check>,
  grades: Array<GradeRecord>,
) {
  const variants = [...new Set(trials.map((t) => t.variantId))].sort().map((variant) => {
    const rows = trials.filter((t) => t.variantId === variant);
    const keys = new Set(rows.map(trialKey));
    const results = checks.filter((c) => keys.has(c.trialKey));
    const metrics = rows.flatMap((t) =>
      t.outcome.status === "completed" ? [t.outcome.metrics] : [],
    );
    const scores = grades.flatMap((g) =>
      g.scores.filter((s) => keys.has(s.trialKey)).map((s) => s.score),
    );
    return {
      variant,
      attempts: rows.length,
      completed: metrics.length,
      failed: rows.filter((t) => t.outcome.status === "failed").length,
      timedOut: rows.filter((t) => t.outcome.status === "timed_out").length,
      wallMs: stats(rows.map((t) => t.outcome.wallMs)),
      checks: results.length,
      passed: results.filter((c) => c.status === "passed").length,
      score: stats(scores),
      toolCalls: metrics.reduce((total, m) => total + m.toolCalls, 0),
      subagents: metrics.reduce((total, m) => total + m.subagents, 0),
      errors: metrics.reduce((total, m) => total + m.errors, 0),
      tokens: metrics.reduce(
        (sum, { tokens }) =>
          sum +
          tokens.input +
          tokens.output +
          tokens.reasoning +
          tokens.cacheRead +
          tokens.cacheWrite,
        0,
      ),
      reportedCost: metrics.reduce((a, m) => a + m.reportedCost, 0),
      estimatedCost: metrics.reduce((a, m) => a + m.estimatedCost, 0),
      partial: metrics.some((m) => m.partial) || metrics.length !== rows.length,
    };
  });
  return { variants, trials, checks, grades };
}
type Report = ReturnType<typeof aggregateRun>;
export function formatJsonReport(r: Report) {
  return JSON.stringify(r, null, 2);
}
export function formatMarkdownReport(r: Report) {
  return [
    "# Evaluation",
    "",
    "Variant | Completed / attempts | Failed | Timeout | Mean ms | Checks passed | Score mean (range; n) | Reported USD | Estimated USD | Partial",
    "---|---|---|---|---|---|---|---|---|---",
    ...r.variants.map((v) =>
      [
        v.variant,
        `${v.completed}/${v.attempts}`,
        v.failed,
        v.timedOut,
        v.wallMs?.mean.toFixed(0),
        `${v.passed}/${v.checks}`,
        v.score ? `${v.score.mean.toFixed(2)} (${v.score.min}–${v.score.max}; ${v.score.n})` : "—",
        v.reportedCost.toFixed(4),
        v.estimatedCost.toFixed(4),
        v.partial ? "yes" : "no",
      ].join(" | "),
    ),
    "",
    "Variant | Tokens (including cache) | Tool calls | Subagents | Errors",
    "---|---|---|---|---",
    ...r.variants.map((v) => [v.variant, v.tokens, v.toolCalls, v.subagents, v.errors].join(" | ")),
    "",
    "Wall time includes all attempts. Costs cover completed trials only. Scores pool all recorded judge votes.",
  ].join("\n");
}
