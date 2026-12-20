import { previousPairKeys, comparisonPlan, link, matchPairs, pairKey } from "./pairs.ts";
import type { PairRecord } from "./pairs.ts";
import { sampler } from "./confidence.ts";
import { judgeKey } from "./votes.ts";
import { family } from "./audit.ts";
import { exhaustedProviders, providerOf } from "./quota.ts";
import type { RunSnapshot } from "./audit.ts";
import type { Question } from "./question-schema.ts";
import type { Catalog, Row } from "./questions.ts";
import type { Id } from "./types.ts";
import { InputError } from "./parse.ts";

export function matchups(q: Question, rows: Array<Row>, catalog: Catalog) {
  const quality = q.quality;
  if (!quality) {
    return [];
  }
  const panel = catalog.panels.find((p) => p.id === quality.panel);
  if (!panel) {
    throw new InputError(`Missing pair panel ${quality.panel}`);
  }
  const reference = catalog.references?.get(panel.id) ?? "";
  if (panel.processReference && !reference) {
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
    const pairs = matchPairs(side(rule.arm), side(rule.against)).map((pair) => {
      const judges = [
        ...new Map(
          panel.judges
            .filter(
              (j) =>
                q.judgePolicy === "all" ||
                [pair.left, pair.right].every((r) => family(r.model) !== family(j.model)),
            )
            .map((j) => [judgeKey(j), j]),
        ).values(),
      ];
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
  const coverage = (100 * reps.reduce((n, x) => n + x, 0)) / (minCases * minReps);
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
  const blocked = exhaustedProviders(runs);
  const records = runs.flatMap((r) => r.pairs ?? []).filter((p) => p.status === "completed");
  const groups = matchups(q, rows, catalog).map(({ rule, panel, reference, pairs }) => {
    const evidence = pairs.map(({ pair, judges }) => {
      const left = link(pair.left),
        right = link(pair.right);
      const votes = records
        .values()
        .filter((record) => {
          if (!judges.some((j) => judgeKey(j) === judgeKey(record.judge))) {
            return false;
          }
          const plan = comparisonPlan(pair, record.judge, panel.id, reference, record.draw, [
            record,
          ]);
          const key = pairKey(record);
          return key === pairKey(plan) || previousPairKeys(pair, plan).includes(key);
        })
        .map((record) => unblind(record, left))
        .toArray();
      const required = judges.filter((j) => !blocked.has(providerOf(j.model)));
      const missing = required.filter((j) => !votes.some((v) => judgeKey(v.judge) === judgeKey(j)));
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
    const detail = result.total
      ? `${display(rule.arm)} ${result.arm.wins}/${result.total}, ${display(rule.against)} ${result.against.wins}/${result.total}, none ${result.none}; meaningful/critical false alarms ${result.arm.seriousFalseAlarms}/${result.against.seriousFalseAlarms}.`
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
      ...result,
      winner,
    };
  });
  const limiting = groups.reduce((a, b) => (a.confidence.value <= b.confidence.value ? a : b));
  const times = [
    ...new Set(groups.flatMap((g) => g.pairs.flatMap((p) => p.votes.map((v) => v.createdAt)))),
  ].sort((a, b) => a - b);
  const history = times
    .filter((_, i) => i === times.length - 1 || i % Math.ceil(times.length / 32) === 0)
    .map((at) => ({
      at,
      confidence: Math.min(
        ...groups.map((g) => {
          const items = g.pairs.map((p) => ({
            ...p,
            votes: p.votes.filter((v) => v.createdAt <= at),
            complete:
              p.complete &&
              p.votes.every(
                (v) =>
                  v.createdAt <= at ||
                  p.votes.some((x) => judgeKey(x.judge) === judgeKey(v.judge) && x.createdAt <= at),
              ),
          }));
          return estimate(items, q, config.minShare).confidence.value;
        }),
      ),
    }));
  const overall = {
    value: limiting.confidence.value,
    limitedBy: {
      criterionId: limiting.id,
      factor:
        limiting.confidence.stability <= limiting.confidence.coverage
          ? ("stability" as const)
          : ("coverage" as const),
    },
    history,
  };
  const models = [...new Set(groups.flatMap((g) => [g.armKey, g.againstKey]))];
  const winner =
    q.compare.by === "model" && groups.every((g) => g.rating.result !== "insufficient")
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
    winner,
    overall,
    version: q.ruleVersion,
    criteria: groups.map((g) => g.rating),
  };
}
