import type { RunSnapshot } from "./audit.ts";
import { reviewDigests, ordinaryVotes, historicalCase } from "./questions.ts";
import { judgeNames } from "./versions.ts";
import { reportPanels, byJudge, countedJudges, trialVotes, judgeKey } from "./votes.ts";
import { runCosts, costTable } from "./costs.ts";
import { quotaCounts } from "./quota.ts";
import { trialKey } from "./matrix.ts";
import type { Id, Panel, Trial } from "./types.ts";

function stats(values: Array<number>) {
  if (!values.length) {
    return null;
  }
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  return { n: values.length, mean, min: Math.min(...values), max: Math.max(...values) };
}

export function scoredRun(
  run: Pick<
    RunSnapshot,
    | "attempts"
    | "reviewAttempts"
    | "pairs"
    | "trials"
    | "checks"
    | "grades"
    | "panels"
    | "currentCases"
    | "references"
  > & { runId?: Id; spec: Pick<RunSnapshot["spec"], "cases"> },
  panel?: Id,
) {
  const { trials, checks, grades, panels: definitions } = run;
  const tasks = new Map(
    trials.map((t) => [trialKey(t), run.spec.cases.find((c) => c.id === t.caseId)]),
  );
  const available = reportPanels(grades, definitions).filter(
    (p) => panel === undefined || p.id === panel,
  );
  if (panel !== undefined && !available.length) {
    throw Error(`No grades for panel ${panel}`);
  }
  const panels = available.map((p) => p.id);
  const members = new Set(countedJudges(...available).map(judgeKey));
  const selected =
    panel === undefined ? grades : grades.filter((g) => members.has(judgeKey(g.judge)));
  const names = judgeNames([{ grades: selected }]);
  const grouped = trialVotes(selected);
  function votesFor(key: string, panels: ReadonlyArray<Panel>) {
    const votes = grouped.get(key) ?? [];
    const task = tasks.get(key);
    if (!task) {
      return [];
    }
    return ordinaryVotes(
      votes,
      historicalCase(task, run.currentCases ?? []),
      panels,
      reviewDigests(trials),
      run.references,
    );
  }
  const counted = new Set<string>();
  function meanScore(rows: ReadonlyArray<Trial>) {
    const values = rows.flatMap((t) => {
      if (t.outcome.status !== "completed") {
        return [];
      }
      const votes = votesFor(trialKey(t), available);
      for (const v of votes) {
        counted.add(v.score.voteId);
      }
      return byJudge(votes).map((v) => v.score);
    });
    return stats(values)?.mean ?? null;
  }
  const variants = [...new Set(trials.map((t) => t.variantId))].sort().map((variant) => {
    const rows = trials.filter((t) => t.variantId === variant);
    const keys = new Set(
      rows.flatMap((t) => (t.outcome.status === "completed" ? [trialKey(t)] : [])),
    );
    const results = checks.filter((c) => keys.has(c.trialKey));
    const metrics = rows.flatMap((t) =>
      t.outcome.status === "completed" ? [t.outcome.metrics] : [],
    );
    const scoresByPanel = panels.map((id) => {
      const selected = available.filter((p) => p.id === id);
      const roster = new Map(countedJudges(...selected).map((j) => [judgeKey(j), j]));
      const votes = [...keys].flatMap((key) =>
        byJudge(votesFor(key, selected)).flatMap((v) => {
          const judge = roster.get(v.key);
          return judge ? [{ judge: judge.id, model: judge.model, score: v.score }] : [];
        }),
      );
      const judges = [...Map.groupBy(votes, (v) => v.model)]
        .map(([model, items]) => ({
          judge: items[0].judge,
          ...names.identity(model),
          score: stats(items.map((v) => v.score)),
        }))
        .sort((a, b) => a.judge.localeCompare(b.judge));
      return { panel: id, score: stats(votes.map((v) => v.score)), judges };
    });
    return {
      variant,
      meanScore: meanScore(rows),
      costs: runCosts(rows, selected, run, panel),
      attempts: rows.length,
      completed: metrics.length,
      failed: rows.filter((t) => t.outcome.status === "failed").length,
      quotaExhausted: rows.filter((t) => t.outcome.status === "quota_exhausted").length,
      timedOut: rows.filter((t) => t.outcome.status === "timed_out").length,
      wallMs: stats(rows.map((t) => t.outcome.wallMs)),
      checks: results.length,
      passed: results.filter((c) => c.status === "passed").length,
      scoresByPanel,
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
  const cases = [...Map.groupBy(trials, (t) => t.caseId)].map(([caseId, items]) => ({
    caseId,
    scores: [...Map.groupBy(items, (t) => t.variantId)].map(([variant, rows]) => ({
      variant,
      meanScore: meanScore(rows),
    })),
    costs: runCosts(items, selected, run, panel),
  }));
  const report = {
    costs: runCosts(trials, selected, run, panel),
    cases,
    variants,
    trials,
    checks,
    grades: selected,
    panels,
    ...quotaCounts(trials, selected),
  };
  return { report, counted };
}
export function aggregateRun(...args: Parameters<typeof scoredRun>) {
  return scoredRun(...args).report;
}
type Report = ReturnType<typeof aggregateRun>;
export function formatJsonReport(r: Report) {
  return JSON.stringify(r, null, 2);
}
export function formatMarkdownReport(r: Report) {
  return [
    "# Evaluation",
    "",
    ...r.panels.flatMap((panel, i) => [
      `## Panel: ${panel}`,
      "",
      "Setup | Score mean (range; n) | Judge means",
      "---|---|---",
      ...r.variants.map((v) => {
        const { score, judges } = v.scoresByPanel[i];
        return [
          v.variant,
          score ? `${score.mean.toFixed(2)} (${score.min}–${score.max}; ${score.n})` : "—",
          judges.map((j) => `${j.judge}: ${j.score?.mean.toFixed(2)}`).join(", ") || "—",
        ].join(" | ");
      }),
      "",
    ]),
    `Quota exhausted: ${r.quotaExhausted} trials, ${r.quotaExhaustedGrades} judge requests (${r.quotaExhaustedVotes} votes).`,
    "",
    "## Trials",
    "",
    "Setup | Completed / attempts | Failed | Timeout | Quota exhausted | Mean ms | Checks passed",
    "---|---|---|---|---|---|---",
    ...r.variants.map((v) =>
      [
        v.variant,
        `${v.completed}/${v.attempts}`,
        v.failed,
        v.timedOut,
        v.quotaExhausted,
        v.wallMs?.mean.toFixed(0),
        v.checks ? `${v.passed}/${v.checks}` : "—",
      ].join(" | "),
    ),
    "",
    "Setup | Tokens (including cache) | Tool calls | Subagents | Errors",
    "---|---|---|---|---",
    ...r.variants.map((v) => [v.variant, v.tokens, v.toolCalls, v.subagents, v.errors].join(" | ")),
    "",
    "Wall time includes all attempts. Judge requests are split evenly across their votes.",
    "",
    ...costTable([
      { name: "Run", costs: r.costs },
      ...r.variants.map((v) => ({ name: v.variant, costs: v.costs })),
      ...r.cases.map((c) => ({ name: `Case: ${c.caseId}`, costs: c.costs })),
    ]),
  ].join("\n");
}
