import { byJudge } from "./votes.ts";
import type { Row, Criterion } from "./questions.ts";
import type { Question } from "./question-schema.ts";
import type { Id } from "./types.ts";

type Verdict = (rule: Criterion, groups: Map<Id, Array<Row>>) => string | null;
type Confidence = { value: number; stability: number; coverage: number; reason?: string };

export function compared(rule: Criterion, keys: Set<Id>) {
  return rule.kind === "rank"
    ? [...keys]
    : "against" in rule
      ? [rule.arm, rule.against]
      : [rule.arm];
}
export function sampler() {
  let state = 5_370_206;
  return function draw<T>(values: Array<T>): T {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return values[Math.floor(((state >>> 0) / 2 ** 32) * values.length)];
  };
}

function estimate(
  q: Question,
  rule: Criterion,
  keys: Set<Id>,
  rows: Array<Row>,
  verdict: Verdict,
  B: number,
): Confidence {
  const required = compared(rule, keys);
  const relevant = rows.filter(
    (r) => required.includes(r.key) && (q.judgePolicy === "all" || r.votes.length > 0),
  );
  const groups = Map.groupBy(relevant, (r) => r.key);
  const { minCases, minReps } = q.settle;
  const paired = [...Map.groupBy(relevant, (r) => r.task.id).values()].flatMap((items) => {
    const arms = Map.groupBy(items, (r) => r.key);
    if (arms.size !== required.length) {
      return [];
    }
    // Preserve each model's mix of repetitions when comparing skill settings.
    const split = rule.kind === "retain" || (rule.kind === "compare" && rule.scope === "any_model");
    const buckets = split ? [...Map.groupBy(items, (r) => r.model).values()] : [items];
    const pairs = buckets.flatMap((bucket) => {
      const sides = [...Map.groupBy(bucket, (r) => r.key).values()];
      return sides.length === required.length ? [sides] : [];
    });
    if (!pairs.length) {
      return [];
    }
    const strata = pairs.flat();
    const reps = Math.min(
      minReps,
      pairs.reduce((n, sides) => n + Math.min(...sides.map((a) => a.length)), 0),
    );
    return [{ strata, reps }];
  });
  const coverage = Math.min(
    100,
    (100 * paired.reduce((n, c) => n + c.reps, 0)) / (minCases * minReps),
  );
  const full = verdict(rule, groups);
  if (!full || !paired.length) {
    return {
      value: 0,
      coverage,
      stability: 0,
      reason: full ? "No paired cases." : "No measurable verdict for all required arms.",
    };
  }
  const draw = sampler();
  let matches = 0;
  for (let i = 0; i < B; i++) {
    const sample = new Map<Id, Array<Row>>(required.map((k) => [k, []]));
    for (let n = 0; n < paired.length; n++) {
      const { strata } = draw(paired);
      if (rule.kind === "judge_effort") {
        for (const side of strata) {
          sample.get(side[0].key)?.push(...side);
        }
        continue;
      }
      for (const reps of strata) {
        for (let j = 0; j < reps.length; j++) {
          const r = draw(reps);
          const judges = byJudge(r.votes);
          sample.get(r.key)?.push({
            ...r,
            votes: judges.flatMap((_, index) =>
              draw(judges).group.map((v) => ({ ...v, draw: index })),
            ),
          });
        }
      }
    }
    if (verdict(rule, sample) === full) {
      matches++;
    }
  }
  const stability = (100 * matches) / B;
  return { value: Math.round(Math.min(stability, coverage)), stability, coverage };
}

export function confidence(
  q: Question,
  rows: Array<Row>,
  keys: Set<Id>,
  verdict: Verdict,
  B = 1000,
) {
  if (!Number.isSafeInteger(B) || B < 1) {
    throw Error("Invalid resample count");
  }
  const rules = q.settle.criteria;
  const criteria = rules.map((rule) => estimate(q, rule, keys, rows, verdict, B));
  const limit = criteria.reduce((a, c, i) => (c.value < criteria[a].value ? i : a), 0);
  const { value, stability, coverage } = criteria[limit];
  const limitedBy = {
    criterionId: rules[limit].id,
    factor: stability <= coverage ? ("stability" as const) : ("coverage" as const),
  };
  const times = q.references
    ? []
    : [
        ...new Set(
          rows
            .flatMap((r) => [
              r.trial.createdAt,
              ...(r.billed ?? r.votes).map((v) => v.grade.createdAt),
            ])
            .filter((t): t is number => typeof t === "number"),
        ),
      ].sort((a, b) => a - b);
  const points =
    times.length <= 64
      ? times
      : Array.from({ length: 64 }, (_, i) => times[Math.round((i * (times.length - 1)) / 63)]);
  const history = points.map((at) => {
    if (
      at === times.at(-1) &&
      rows.every(
        (r) =>
          typeof r.trial.createdAt === "number" &&
          (r.billed ?? r.votes).every((v) => typeof v.grade.createdAt === "number"),
      )
    ) {
      return { at, confidence: value };
    }
    const past = rows
      .values()
      .filter((r) => (r.trial.createdAt ?? Infinity) <= at)
      .map((r) => ({
        ...r,
        billed: r.billed?.filter((v) => (v.grade.createdAt ?? Infinity) <= at),
        votes: r.votes.filter((v) => (v.grade.createdAt ?? Infinity) <= at),
      }))
      .toArray();
    let score = 100;
    for (const rule of rules) {
      score = Math.min(score, estimate(q, rule, keys, past, verdict, B).value);
      if (!score) {
        break;
      }
    }
    return { at, confidence: score };
  });
  return { criteria, overall: { value, limitedBy, history } };
}
