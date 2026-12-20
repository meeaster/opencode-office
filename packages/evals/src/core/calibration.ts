import type { RunSnapshot } from "./audit.ts";
import { judgePrices } from "./effort-pricing.ts";
import { answerKeyVersion } from "./blind.ts";
import { consensusDelta, repeatDrift } from "./audit.ts";
import { judgeCosts } from "./costs.ts";
import { trialKey } from "./matrix.ts";
import { byJudge, judgeKey } from "./votes.ts";
import type { Question } from "./question-schema.ts";
import type { Criterion, Row } from "./questions.ts";
import type { Id, Judge } from "./types.ts";

type Reference = NonNullable<Question["references"]>[number];
type Rule = Extract<Criterion, { kind: "judge_effort" }>;
function mean(values: Array<number>) {
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
}
function majority(values: Array<number>) {
  const fraction = mean(values);
  return fraction === null || fraction === 0.5 ? null : Number(fraction > 0.5);
}
function assess(row: Row, ref: Reference, judge: Judge, verified: boolean) {
  const panel = byJudge(row.votes);
  const own = panel.find((j) => j.key === judgeKey(judge));
  const key = row.task.expect;
  if (!own || !key || answerKeyVersion(key) !== ref.version) {
    return [];
  }
  const defects = key.kind === "clean" ? [] : key.defects;
  const acceptable = key.acceptable ?? [];
  const peers = panel.filter((j) => j !== own);
  const delta = consensusDelta(
    own.score,
    peers.map((p) => p.score),
  );
  const agreement = (important: boolean) => {
    const call = (j: (typeof panel)[number]) =>
      majority(
        j.group.flatMap(({ score }) =>
          score.falseAlarms
            ? [Number(score.falseAlarms.some((a) => !important || a.severity === "important"))]
            : [],
        ),
      );
    const others = majority(
      peers
        .values()
        .map(call)
        .filter((v) => v !== null)
        .toArray(),
    );
    const self = call(own);
    return others === null || self === null ? null : Number(others === self);
  };
  if (
    own.group.some(
      ({ score }) =>
        !score.defects || !score.falseAlarms || (acceptable.length && !score.acceptable),
    )
  ) {
    return [];
  }
  const defect: Array<number> = [],
    accepted: Array<number> = [],
    alarmCall: Array<number> = [];
  if (verified && "defects" in ref) {
    if (
      ref.defects.some((id) => !defects.some((d) => d.id === id)) ||
      ref.acceptable.some((id) => !acceptable.some((d) => d.id === id))
    ) {
      throw Error("Unknown finding in reference " + ref.run + "/" + ref.trial);
    }
    for (const { score } of own.group) {
      for (const { id } of defects) {
        defect.push(
          Number(score.defects?.find((d) => d.id === id)?.found === ref.defects.includes(id)),
        );
      }
      for (const { id } of acceptable) {
        accepted.push(Number(score.acceptable?.includes(id) === ref.acceptable.includes(id)));
      }
      alarmCall.push(Number(Boolean(score.falseAlarms?.length) === ref.falseAlarm));
    }
  }
  const weight = 1 / own.group.length;
  return [
    {
      ...row,
      key: judge.id,
      model: judge.model,
      votes: own.group,
      calibration: {
        split: ref.split,
        alarmCall,
        defect,
        accepted,
        weight,
        alarm: agreement(false),
        severity: agreement(true),
        error: delta === null ? null : Math.abs(delta),
        drift: mean(repeatDrift(own.group)),
      },
    },
  ];
}
export type Calibration = ReturnType<typeof assess>[number]["calibration"];
export function judgeMetrics(rows: Array<Row>) {
  const cells = rows.flatMap((r) => (r.calibration ? [r.calibration] : []));
  const votes = rows.flatMap((r) => r.votes);
  const prices = votes.map(({ grade }) => {
    const { cost, costPerVote } = judgeCosts([grade]);
    return cost.partial ? null : costPerVote;
  });
  const times = votes.map(({ grade }) =>
    grade.wallMs === null ? null : grade.wallMs / grade.scores.length,
  );
  const drift = cells.flatMap((c) => (c.drift === null ? [] : [c.drift]));
  const errors = cells.flatMap((c) => (c.error === null ? [] : [c.error]));
  const alarms = cells.flatMap((c) => (c.alarm === null ? [] : [c.alarm]));
  function accuracy(kinds: Array<"defect" | "accepted" | "alarmCall">, split?: "dev" | "holdout") {
    let n = 0,
      correct = 0;
    for (const c of cells) {
      if (split && c.split !== split) {
        continue;
      }
      for (const kind of kinds) {
        for (const value of c[kind]) {
          n += c.weight;
          correct += value * c.weight;
        }
      }
    }
    return { n, value: n ? correct / n : null };
  }
  const classified = (split?: "dev" | "holdout") =>
    accuracy(["defect", "accepted", "alarmCall"], split);
  const classification = classified();
  const severity = cells.flatMap((c) => (c.severity === null ? [] : [c.severity]));
  return {
    classification: classification.value,
    bySplit: { dev: classified("dev"), holdout: classified("holdout") },
    falseAlarmAccuracy: accuracy(["alarmCall"]).value,
    classifiedFindings: classification.n,
    defectAgreement: accuracy(["defect"]).value,
    acceptableAgreement: accuracy(["accepted"]).value,
    falseAlarmAgreement: mean(alarms),
    falseAlarmReviews: alarms.length,
    severityAgreement: mean(severity),
    severityReviews: severity.length,
    consensusMae: mean(errors),
    sharedReviews: errors.length,
    repeatDrift: mean(drift),
    repeatDriftReason: drift.length ? null : "no repeat votes",
    repeatedReviews: drift.length,
    costPerVote: prices.includes(null) ? null : mean(prices.filter((n) => n !== null)),
    wallMsPerVote: times.includes(null) ? null : mean(times.filter((n) => n !== null)),
    votes: votes.length,
  };
}
export function judgeDecision(rule: Rule, groups: Map<Id, Array<Row>>) {
  const high = groups.get(rule.arm) ?? [],
    low = groups.get(rule.against) ?? [];
  const a = judgeMetrics(high),
    b = judgeMetrics(low);
  if (
    a.consensusMae === null ||
    b.consensusMae === null ||
    a.sharedReviews !== high.length ||
    b.sharedReviews !== low.length
  ) {
    return null;
  }

  const mae = b.consensusMae - a.consensusMae;
  const repeats = a.repeatedReviews === high.length && b.repeatedReviews === low.length;
  const drift =
    repeats &&
    a.repeatDrift !== null &&
    b.repeatDrift !== null &&
    b.repeatDrift > 0 &&
    a.repeatDrift <= rule.driftRatio * b.repeatDrift;
  const change =
    a.classification === null || b.classification === null
      ? null
      : a.classification - b.classification;
  const gain = (change !== null && change > 0) || mae + 1e-10 >= rule.maeGain || drift;
  const pass = gain ? true : repeats ? false : null;
  return {
    pass,
    detail: `Classification Δ ${change?.toFixed(3) ?? "unavailable"}, MAE reduction ${mae.toFixed(3)}. ${repeats ? "Drift measured." : "Drift pending exact repeats."}`,
  };
}
export function calibrate(
  q: Question,
  reviews: Array<Row>,
  judges: Array<Judge>,
  history: ReadonlyArray<RunSnapshot>,
) {
  const priceRequest = judgePrices(history);
  const refs = q.references ?? [];
  const lookup = new Map(reviews.map((r) => [r.run + "/" + trialKey(r.trial), r]));
  const rows = refs.flatMap((ref) => {
    const review = lookup.get(ref.run + "/" + ref.trial);
    return review
      ? judges.flatMap((j) => assess(review, ref, j, q.referenceStatus === "verified"))
      : [];
  });
  const groups = Map.groupBy(rows, (r) => r.key);
  const gaps: Array<{ text: string; estUsd: number | null; billing: string }> = [];
  const paired: Array<Row> = [];
  for (const rule of q.settle.criteria) {
    if (rule.kind !== "judge_effort") {
      throw Error("Expected judge pair");
    }
    const [a, b] = [rule.arm, rule.against].map((id) => judges.find((j) => j.id === id));
    if (
      !a ||
      !b ||
      a.agent !== b.agent ||
      a.model.split("#")[0] !== b.model.split("#")[0] ||
      a.model === b.model
    ) {
      throw Error("Expected two efforts of the same judge");
    }
    const x = groups.get(a.id) ?? [],
      y = groups.get(b.id) ?? [];
    for (const [judge, items, other] of [
      [a, x, y],
      [b, y, x],
    ] as const) {
      const missing = refs.length - items.length;
      if (!missing) {
        continue;
      }
      const source = items.length ? items : other;
      const covered = new Set(items.map((r) => r.run + "/" + trialKey(r.trial)));
      const bundles = new Map<string, number>();
      for (const ref of refs) {
        const key = ref.run + "/" + ref.trial;
        if (covered.has(key)) {
          continue;
        }
        const caseId = lookup.get(key)?.task.id;
        const run = history.find((r) => r.runId === ref.run);
        const count = run?.trials.filter(
          (t) => t.caseId === caseId && t.outcome.status === "completed",
        ).length;
        bundles.set(ref.run + "/" + caseId, count ?? 0);
      }
      const prices = [...bundles.values()].map((n) =>
        n ? priceRequest(judge.model, n) : undefined,
      );
      const uplift = prices[0]?.uplift;
      const estUsd = prices.some((p) => !p)
        ? null
        : prices.reduce((sum, p) => sum + (p?.usd ?? 0), 0);
      const billing = judgeCosts(source.flatMap((r) => r.votes.map((v) => v.grade))).cost.billing;
      gaps.push({
        text: `${judge.id}: ${missing} missing current-key votes${uplift ? ` (unobserved: ${uplift.factor.toFixed(2)}× ${uplift.from}, ${uplift.source})` : ""}.`,
        estUsd,
        billing,
      });
    }
    if (x.length === refs.length && y.length === refs.length) {
      paired.push(...x, ...y);
      if ((judgeDecision(rule, groups)?.pass ?? null) === null) {
        gaps.push({
          text: `${rule.id}: need peer scores or exact repeats.`,
          estUsd: null,
          billing: "unknown",
        });
      }
    }
  }
  return { rows, paired, gaps };
}
