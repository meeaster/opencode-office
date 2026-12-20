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
function assess(row: Row, ref: Reference, judge: Judge) {
  const panel = byJudge(row.votes);
  const own = panel.find((j) => j.key === judgeKey(judge));
  const key = row.task.expect;
  if (!own || !key || answerKeyVersion(key) !== ref.version) {
    return [];
  }
  const defects = key.kind === "clean" ? [] : key.defects;
  const acceptable = key.acceptable ?? [];
  if (
    ref.defects.some((id) => !defects.some((d) => d.id === id)) ||
    ref.acceptable.some((id) => !acceptable.some((d) => d.id === id))
  ) {
    throw Error("Unknown reference finding for " + ref.trial);
  }
  const peers = panel.filter((j) => j !== own);
  const delta = consensusDelta(
    own.score,
    peers.map((p) => p.score),
  );
  const severity = (j: typeof own) =>
    majority(
      j.group.flatMap(({ score }) =>
        score.falseAlarms
          ? [Number(score.falseAlarms.some((a) => a.severity === "important"))]
          : [],
      ),
    );
  const others = majority(
      peers
        .values()
        .map(severity)
        .filter((v) => v !== null)
        .toArray(),
    ),
    self = severity(own);
  const checks = own.group.map(({ score }) => {
    if (
      !score.falseAlarms ||
      !score.defects ||
      defects.some((d) => !score.defects?.some((x) => x.id === d.id)) ||
      (acceptable.length && !score.acceptable)
    ) {
      return null;
    }
    return {
      defects: defects.map((d) =>
        Number(score.defects?.find((x) => x.id === d.id)?.found === ref.defects.includes(d.id)),
      ),
      acceptable: acceptable.map((d) =>
        Number(score.acceptable?.includes(d.id) === ref.acceptable.includes(d.id)),
      ),
      alarm: Number(Boolean(score.falseAlarms.length) === ref.falseAlarm),
    };
  });
  if (checks.some((c) => c === null)) {
    return [];
  }
  const valid = checks.filter((c) => c !== null);
  const classification = [
    ...defects.map((_, i) => mean(valid.map((v) => v.defects[i])) ?? 0),
    ...acceptable.map((_, i) => mean(valid.map((v) => v.acceptable[i])) ?? 0),
    mean(valid.map((v) => v.alarm)) ?? 0,
  ];
  return [
    {
      ...row,
      key: judge.id,
      model: judge.model,
      votes: own.group,
      calibration: {
        classification,
        defect: classification.slice(0, defects.length),
        acceptable: classification.slice(defects.length, -1),
        alarm: classification.slice(-1),
        severity: others === null || self === null ? null : Number(others === self),
        error: delta === null ? null : Math.abs(delta),
        drift: mean(repeatDrift(own.group, row.task)),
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
    grade.wallMs === undefined ? null : grade.wallMs / grade.scores.length,
  );
  const drift = cells.flatMap((c) => (c.drift === null ? [] : [c.drift]));
  const errors = cells.flatMap((c) => (c.error === null ? [] : [c.error]));
  const severity = cells.flatMap((c) => (c.severity === null ? [] : [c.severity]));
  return {
    classification: mean(cells.flatMap((c) => c.classification)),
    defectAgreement: mean(cells.flatMap((c) => c.defect)),
    acceptableAgreement: mean(cells.flatMap((c) => c.acceptable)),
    falseAlarmAgreement: mean(cells.flatMap((c) => c.alarm)),
    severityAgreement: mean(severity),
    severityReviews: severity.length,
    consensusMae: mean(errors),
    sharedReviews: errors.length,
    repeatDrift: mean(drift),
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
    a.costPerVote === null ||
    b.costPerVote === null ||
    b.costPerVote <= 0 ||
    a.classification === null ||
    b.classification === null ||
    a.consensusMae === null ||
    b.consensusMae === null ||
    a.sharedReviews !== high.length ||
    b.sharedReviews !== low.length
  ) {
    return null;
  }
  const ratio = a.costPerVote / b.costPerVote;
  const mae = b.consensusMae - a.consensusMae;
  const repeats = a.repeatedReviews === high.length && b.repeatedReviews === low.length;
  const drift =
    repeats &&
    a.repeatDrift !== null &&
    b.repeatDrift !== null &&
    b.repeatDrift > 0 &&
    a.repeatDrift <= rule.driftRatio * b.repeatDrift;
  const gain = a.classification > b.classification || mae + 1e-10 >= rule.maeGain || drift;
  const pass = ratio > rule.costRatio ? false : gain ? true : repeats ? false : null;
  return {
    pass,
    detail: `Classification Δ ${(a.classification - b.classification).toFixed(3)}, MAE reduction ${mae.toFixed(3)}, cost ${ratio.toFixed(2)}×. ${repeats ? "Drift measured." : "Drift pending exact repeats."}`,
  };
}
export function calibrate(q: Question, reviews: Array<Row>, judges: Array<Judge>) {
  const refs = q.references ?? [];
  const lookup = new Map(reviews.map((r) => [r.run + "/" + trialKey(r.trial), r]));
  const rows = refs.flatMap((ref) => {
    const review = lookup.get(ref.run + "/" + ref.trial);
    return review ? judges.flatMap((j) => assess(review, ref, j)) : [];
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
      const price = judgeMetrics(source).costPerVote;
      const billing = judgeCosts(source.flatMap((r) => r.votes.map((v) => v.grade))).cost.billing;
      gaps.push({
        text: `${judge.id}: ${missing} missing current-key votes${items.length ? "" : " (other effort price)"}.`,
        estUsd: price === null ? null : price * missing,
        billing,
      });
    }
    if (x.length === refs.length && y.length === refs.length) {
      paired.push(...x, ...y);
      if ((judgeDecision(rule, groups)?.pass ?? null) === null) {
        gaps.push({
          text: `${rule.id}: need complete pricing, peer scores or exact repeats.`,
          estUsd: null,
          billing: "unknown",
        });
      }
    }
  }
  return { rows, paired, gaps };
}
