import { providerOf } from "./quota.ts";
import type { RunSnapshot } from "./audit.ts";
import type { Case, Variant, Id } from "./types.ts";
import { reviewerPrices, judgePrices } from "./effort-pricing.ts";

export type RangeS = { p10S: number; p50S: number; p90S: number };
type Target =
  | { kind: "review"; variant: Variant; task: Case }
  | { kind: "judge" | "pair"; model: string; count: number; caseId: string };
type RecordItem =
  | RunSnapshot["trials"][number]
  | RunSnapshot["grades"][number]
  | NonNullable<RunSnapshot["pairs"]>[number];
type Observation = { target: Target; seconds: number; record: RecordItem };
function observations(runs: ReadonlyArray<RunSnapshot>) {
  const rows: Array<Observation> = [];
  for (const r of runs) {
    for (const t of r.trials) {
      const variant = r.spec.variants.find((v) => v.id === t.variantId),
        task = r.spec.cases.find((c) => c.id === t.caseId);
      if (variant && task && t.outcome.status === "completed" && t.outcome.wallMs > 0) {
        rows.push({
          target: { kind: "review", variant, task },
          seconds: t.outcome.wallMs / 1000,
          record: t,
        });
      }
    }
    for (const g of [...r.grades, ...(r.pairs ?? [])]) {
      if (g.status === "completed" && g.wallMs && g.wallMs > 0) {
        const caseId =
          ("scores" in g ? g.scores[0]?.trialKey : Object.values(g.unblind)[0])
            ?.split("/")
            .at(-1)
            ?.split("__")[0] ?? "";
        rows.push({
          target: {
            kind: "scores" in g ? "judge" : "pair",
            model: g.judge.model,
            count: "scores" in g ? g.scores.length : Object.keys(g.unblind).length,
            caseId,
          },
          seconds: g.wallMs / 1000,
          record: g,
        });
      }
    }
  }
  return rows;
}
function exclude(runs: ReadonlyArray<RunSnapshot>, record: RecordItem) {
  return runs.map((r) => ({
    ...r,
    trials: r.trials.filter((t) => t !== record),
    grades: r.grades.filter((g) => g !== record),
    pairs: r.pairs?.filter((p) => p !== record),
  }));
}
function quantile(values: Array<number>, q: number) {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[(q > 0.5 ? Math.ceil : Math.floor)((sorted.length - 1) * q)];
}
function predictor(runs: ReadonlyArray<RunSnapshot>, rows: Array<Observation>) {
  const review = reviewerPrices(runs, {}, "seconds"),
    judge = judgePrices(runs, "seconds");
  return (t: Target) => {
    const pool = rows.filter((o) => o.target.kind === t.kind);
    if (t.kind !== "review") {
      const same = pool.filter(
        ({ target: v }) =>
          v.kind !== "review" &&
          v.caseId === t.caseId &&
          v.model === t.model &&
          v.count === t.count,
      );
      if (same.length) {
        return {
          value: quantile(
            same.map((v) => v.seconds),
            0.5,
          ),
          basis: "same-case",
        };
      }
    }
    const result =
      t.kind === "review" ? review(t.variant, t.task) : judge(t.model, t.count, t.kind === "pair");
    if (result && result.usd > 0) {
      return { value: result.usd, basis: result.basis ?? "effort" };
    }
    return pool.length
      ? {
          value: quantile(
            pool.map((v) => v.seconds),
            0.5,
          ),
          basis: "global",
        }
      : null;
  };
}
// Building a feature and reviewing one take different time on the same model.
export function wallTime(runs: ReadonlyArray<RunSnapshot>) {
  const builds = (r: RunSnapshot) => r.spec.cases.some((c) => c.build);
  const build = timeModel(runs.filter(builds)),
    review = timeModel(runs.filter((r) => !builds(r)));
  return (target: Target) =>
    (target.kind === "review" && target.task.build ? build : review)(target);
}
function timeModel(runs: ReadonlyArray<RunSnapshot>) {
  const rows = observations(runs);
  const predict = predictor(runs, rows);
  // Pool relative errors by request type so even singleton case matches have a spread.
  const ratios = new Map<string, Array<number>>();
  for (const row of rows) {
    const estimate = predictor(
      exclude(runs, row.record),
      rows.filter((r) => r !== row),
    )(row.target);
    if (estimate) {
      const bucket = ratios.get(row.target.kind) ?? [];
      bucket.push(row.seconds / estimate.value);
      ratios.set(row.target.kind, bucket);
    }
  }
  return (target: Target) => {
    const point = predict(target);
    if (!point) {
      return { finish: null, basis: "no history" };
    }
    const errors = ratios.get(target.kind) ?? [];
    const bounds = errors.length >= 5 ? errors : [0.5, 1, 1, 1, 2, 2];
    const at = (q: number) => point.value * quantile(bounds, q);
    return {
      finish: { p10S: at(0.1), p50S: at(0.5), p90S: at(0.9) },
      basis: errors.length >= 5 ? point.basis : point.basis + " (default spread)",
    };
  };
}
export function backtest(runs: ReadonlyArray<RunSnapshot>) {
  return observations(runs).map(({ target, seconds, record }) => {
    const { finish, basis } = wallTime(exclude(runs, record))(target);
    return {
      kind: target.kind,
      basis,
      seconds,
      finish,
      ape: finish ? Math.abs(seconds - finish.p50S) / seconds : null,
      inside: finish ? seconds >= finish.p10S && seconds <= finish.p90S : null,
    };
  });
}
export type TimedItem = ReturnType<ReturnType<typeof wallTime>> & {
  case: Id;
  model: string;
  role: "review" | "judge";
  stage: number;
  workers: number;
  startedAt?: number;
};
export function forecast(items: Array<TimedItem>, now: number, elapsedS: number) {
  const basis = [...new Set(items.map((i) => i.basis))];
  if (!items.length || items.some((i) => !i.finish)) {
    return { finish: null, basis };
  }
  function end(q: keyof RangeS) {
    let total = elapsedS;
    for (const stage of Map.groupBy(items, (i) => i.stage).values()) {
      let longest = 0;
      for (const group of Map.groupBy(stage, (i) =>
        i.role === "judge" ? providerOf(i.model) : "",
      ).values()) {
        const lanes = Array<number>(Math.min(group.length, group[0].workers)).fill(0);
        for (const i of group) {
          const slot = lanes.indexOf(Math.min(...lanes));
          const used = i.startedAt === undefined ? 0 : (now - i.startedAt) / 1000;
          lanes[slot] += Math.max(0, (i.finish?.[q] ?? 0) - used);
        }
        longest = Math.max(longest, ...lanes);
      }
      total += longest;
    }
    return total;
  }
  return { finish: { p10S: end("p10S"), p50S: end("p50S"), p90S: end("p90S") }, basis };
}
