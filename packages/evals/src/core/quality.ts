import { pairJudging } from "./costs.ts";
import { pairVotes, link, matchPairs } from "./pairs.ts";
import type { PairRecord } from "./pairs.ts";
import { sampler } from "./confidence.ts";
import { judgeKey } from "./votes.ts";
import { family } from "./audit.ts";
import type { RunSnapshot } from "./audit.ts";
import type { Question } from "./question-schema.ts";
import type { Catalog, Row } from "./questions.ts";
import type { Id, Panel } from "./types.ts";
import { InputError } from "./parse.ts";

export function pairJudges(q: Question, panel: Panel, subjects: Array<string>) {
  return [
    ...new Map(
      panel.judges
        .filter(
          (j) =>
            q.judgePolicy === "all" || subjects.every((model) => family(model) !== family(j.model)),
        )
        .map((j) => [judgeKey(j), j]),
    ).values(),
  ];
}
export function matchups(
  q: Question,
  rows: Array<Row>,
  catalog: Catalog,
  history: ReadonlyArray<PairRecord> = [],
) {
  const quality = q.quality;
  if (!quality) {
    return [];
  }
  const panel = catalog.panels.find((p) => p.id === quality.panel);
  if (!panel) {
    throw new InputError(`Missing pair panel ${quality.panel}`);
  }
  const reference = catalog.references?.get(panel.id) ?? "";
  if (panel.processReference && !catalog.references?.has(panel.id)) {
    throw new InputError("Missing pair process reference");
  }
  return q.settle.criteria.map((rule) => {
    if (rule.kind !== "reviewer_effort" && rule.kind !== "preference") {
      throw new InputError("Expected comparison");
    }
    const side = (key: Id) =>
      rows.filter(
        (r) =>
          r.key === key && (rule.kind !== "preference" || !rule.model || rule.model === r.model),
      );
    const pairs = matchPairs(side(rule.arm), side(rule.against), history).map((pair) => {
      const judges = pairJudges(q, panel, [pair.left.model, pair.right.model]);
      return { pair, judges };
    });
    return { rule, panel, reference, pairs };
  });
}
type Completed = Extract<PairRecord, { status: "completed" }>;
function unblind(record: Completed, left: string) {
  const { preference, differences, falseAlarmIndexes } = record.result;
  const side = (label: string) =>
    record.unblind[label] === left ? ("arm" as const) : ("against" as const);
  return {
    voteId: record.voteId,
    promptVersion: record.promptVersion,
    judge: record.judge,
    createdAt: record.createdAt,
    draw: record.draw,
    seed: record.seed,
    unblind: record.unblind,
    ...record.result,
    preferred: preference === "none" ? ("none" as const) : side(preference),
    differences: differences.map((d, i) => ({
      ...d,
      side: side(d.presentIn),
      falseAlarm: falseAlarmIndexes.includes(i),
    })),
    costUsd: record.metrics.estimatedCost + record.metrics.reportedCost,
    partial: record.metrics.partial,
    wallMs: record.wallMs,
  };
}
type Vote = ReturnType<typeof unblind>;
type Evidence = { caseId: Id; votes: Array<Vote>; complete: boolean };
function counts(votes: Array<Vote>, side: "arm" | "against") {
  const levels = { none: 0, minor: 0, meaningful: 0, critical: 0 };
  let alarms = 0,
    wins = 0;
  for (const vote of votes) {
    if (vote.preferred === side) {
      wins++;
    }
    for (const diff of vote.differences) {
      if (diff.side !== side) {
        continue;
      }
      levels[diff.importance]++;
      if (diff.falseAlarm && (diff.importance === "meaningful" || diff.importance === "critical")) {
        alarms++;
      }
    }
  }
  return {
    wins,
    share: votes.length ? wins / votes.length : null,
    differences: levels,
    seriousFalseAlarms: alarms,
  };
}
function tally(votes: Array<Vote>, bar: number) {
  const arm = counts(votes, "arm"),
    against = counts(votes, "against");
  const passes = (c: typeof arm) => c.share !== null && c.share >= bar && !c.seriousFalseAlarms;
  return {
    arm,
    against,
    total: votes.length,
    none: votes.length - arm.wins - against.wins,
    winner: passes(arm) ? "arm" : passes(against) ? "against" : null,
  };
}
function interval(xs: Array<number>) {
  xs.sort((a, b) => a - b);
  return xs.length ? [xs[24], xs[974]] : null;
}
function estimate(items: Array<Evidence>, q: Question, bar: number) {
  const { minCases, minReps } = q.settle;
  const cases = [
    ...Map.groupBy(
      items.filter((p) => p.votes.length),
      (p) => p.caseId,
    ).values(),
  ];
  const reps = cases
    .map((rows) => Math.min(minReps, rows.filter((r) => r.complete).length))
    .sort((a, b) => b - a)
    .slice(0, minCases);
  const completed = reps.reduce((n, x) => n + x, 0);
  const required = minCases * minReps;
  const coverage = (100 * completed) / required;
  const votes = items.flatMap((p) => p.votes);
  const result = tally(votes, bar);
  const draw = sampler();
  const shares: Array<number> = [],
    other: Array<number> = [];
  let matches = 0;
  if (votes.length) {
    for (let n = 0; n < 1000; n++) {
      const sample = cases.flatMap(() => {
        const rows = draw(cases);
        return rows.flatMap(() => {
          const judges = [...Map.groupBy(draw(rows).votes, (v) => judgeKey(v.judge)).values()];
          return judges.flatMap(() => draw(judges));
        });
      });
      const trial = tally(sample, bar);
      if (
        q.compare.by === "model"
          ? trial.winner === result.winner
          : (trial.winner === "arm") === (result.winner === "arm")
      ) {
        matches++;
      }
      shares.push(trial.arm.share ?? 0);
      other.push(trial.against.share ?? 0);
    }
  }

  const stability = matches / 10;
  return {
    ...result,
    progress: {
      completed,
      required,
      minCases,
      minReps,
      distinctCases: reps.filter((n) => n > 0).length,
      completedCases: reps.filter((n) => n === minReps).length,
    },
    arm: { ...result.arm, interval95: interval(shares) },
    against: { ...result.against, interval95: interval(other) },
    confidence: {
      reason: votes.length ? undefined : "No pair votes",
      coverage,
      stability,
      value: Math.round(Math.min(coverage, stability)),
    },
  };
}
export function qualityEvidence(
  q: Question,
  rows: Array<Row>,
  catalog: Catalog,
  runs: ReadonlyArray<RunSnapshot>,
  display: (key: string) => string,
) {
  const config = q.quality;
  if (!config) {
    return null;
  }
  const records = runs.flatMap((r) => r.pairs ?? []).filter((p) => p.status === "completed");
  const groups = matchups(q, rows, catalog, records).map(({ rule, panel, reference, pairs }) => {
    const selected = pairs.map(({ pair, judges }) =>
      pairVotes(pair, judges, panel.id, reference, records),
    );
    const evidence = pairs.map(({ pair, judges }, i) => {
      const left = link(pair.left),
        right = link(pair.right);
      const votes = selected[i].map((record) => unblind(record, left));
      const missing = judges.filter((j) => !votes.some((v) => judgeKey(v.judge) === judgeKey(j)));
      return {
        caseId: pair.left.task.id,
        left,
        right,
        leftModel: pair.left.model,
        rightModel: pair.right.model,
        votes,
        missing,
        complete: !!votes.length && !missing.length,
      };
    });
    const result = estimate(evidence, q, config.minShare);
    const winner =
      result.winner === "arm" ? rule.arm : result.winner === "against" ? rule.against : null;
    const met = q.compare.by === "model" ? !!winner : winner === rule.arm;
    const veto =
      result.arm.seriousFalseAlarms && q.compare.by !== "model"
        ? " Improvement vetoed by meaningful or critical false alarms."
        : "";
    const detail = result.total
      ? `${display(rule.arm)} ${result.arm.wins}/${result.total} (${((100 * result.arm.wins) / result.total).toFixed(1)}%), ${display(rule.against)} ${result.against.wins}/${result.total}, no preference ${result.none}; meaningful/critical false alarms ${result.arm.seriousFalseAlarms}/${result.against.seriousFalseAlarms}.${veto}`
      : "No pair votes.";
    const rating = {
      id: rule.id,
      text: rule.text,
      detail,
      confidence: result.confidence,
      winner,
      result:
        result.confidence.coverage < 100
          ? ("insufficient" as const)
          : met
            ? ("met" as const)
            : ("not_met" as const),
      leaning:
        result.total && result.confidence.coverage < 100
          ? met
            ? ("toward_met" as const)
            : ("toward_not_met" as const)
          : undefined,
    };
    return {
      id: rule.id,
      armKey: rule.arm,
      againstKey: rule.against,
      model:
        rule.kind === "preference"
          ? rule.model
          : catalog.variants.find((v) => v.id === rule.arm)?.model.split("#")[0],
      rating,
      pairs: evidence,
      judging: pairJudging(
        selected,
        evidence.some((p) => !p.complete),
      ),
      ...result,
      winner,
    };
  });
  const limiting = groups.reduce((a, b) => (a.confidence.value <= b.confidence.value ? a : b));
  const overall = {
    value: limiting.confidence.value,
    limitedBy: {
      criterionId: limiting.id,
      factor:
        limiting.confidence.stability <= limiting.confidence.coverage
          ? ("stability" as const)
          : ("coverage" as const),
    },
  };
  const models = [...new Set(groups.flatMap((g) => [g.armKey, g.againstKey]))];
  const leader =
    q.compare.by === "model"
      ? (models.find((m) =>
          models.every(
            (other) =>
              other === m ||
              groups.some((g) => g.winner === m && [g.armKey, g.againstKey].includes(other)),
          ),
        ) ?? null)
      : null;
  return {
    groups,
    leader,
    winner: groups.every((g) => g.rating.result !== "insufficient") ? leader : null,
    overall,
    version: q.ruleVersion,
    criteria: groups.map((g) => g.rating),
  };
}
