import {
  changeKind,
  InputError,
  id,
  object,
  text,
  list,
  unique,
  positive,
  parseAxes,
  yaml,
} from "./parse.ts";
import type { Id } from "./types.ts";

const judgeMeasures = [
  "classification",
  "false_alarm_agreement",
  "severity_agreement",
  "consensus_mae",
  "repeat_drift",
  "cost_per_vote",
  "wall_ms_per_vote",
] as const;
function reference(x: unknown, verified: boolean) {
  const r = object(x, "run trial version split defects acceptable falseAlarm");
  const base = {
    run: id(r.run),
    trial: text(r.trial, "trial"),
    version: text(r.version, "version"),
  };
  if (
    !verified &&
    r.defects === undefined &&
    r.acceptable === undefined &&
    r.falseAlarm === undefined
  ) {
    return {
      ...base,
      split: r.split === undefined ? undefined : choice(r.split, ["dev", "holdout"] as const),
    };
  }
  if (r.falseAlarm !== null && typeof r.falseAlarm !== "boolean") {
    throw new InputError("Expected reference falseAlarm");
  }
  return {
    ...base,
    split: choice(r.split, ["dev", "holdout"] as const),
    defects: unique(list(r.defects, id), (v) => v),
    acceptable: unique(list(r.acceptable, id), (v) => v),
    falseAlarm: r.falseAlarm,
  };
}
const qualityMeasures = [
  "score",
  "defect_recall",
  "false_alarms",
  "important_false_alarms",
] as const;
const measures = [
  ...qualityMeasures,
  "wall_ms_per_trial",
  "cost_per_trial",
  "judge_cost_per_trial",
  "total_cost",
] as const;
type Measure = (typeof qualityMeasures)[number];
type Criterion = { id: Id; text: string } & (
  | { kind: "threshold"; arm: Id; measure: Measure; op: "gte" | "lte"; value: number }
  | {
      kind: "compare";
      arm: Id;
      against: Id;
      measure: Measure;
      op: "gt" | "lte" | "gte";
      margin: number;
      scope: "overall" | "any_model";
    }
  | {
      kind: "reviewer_effort";
      arm: Id;
      against: Id;
    }
  | {
      kind: "judge_effort";
      arm: Id;
      against: Id;
      maeGain: number;
      driftRatio: number;
    }
  | { kind: "retain"; arm: Id; against: Id }
  | { kind: "preference"; arm: Id; against: Id; model?: string }
);
function choice<T extends string>(value: unknown, options: ReadonlyArray<T>): T {
  const match = options.find((o) => o === value);
  if (!match) {
    throw new InputError(`Expected ${options.join(" | ")}`);
  }
  return match;
}
function amount(x: unknown) {
  if (typeof x !== "number" || !Number.isFinite(x) || x < 0) {
    throw new InputError("Expected nonnegative number");
  }
  return x;
}
function items<T>(x: unknown, parse: (v: unknown) => T, key: (v: T) => string) {
  const values = unique(list(x, parse), key);
  if (!values.length) {
    throw new InputError("Empty selection");
  }
  return values;
}
function ids(x: unknown) {
  return items(x, id, (v) => v);
}
function criterion(x: unknown): Criterion {
  const c = object(x);
  const base = { id: id(c.id), text: text(c.text, "criterion") };
  switch (c.kind) {
    case "threshold":
      object(c, "id text kind arm measure op value");
      return {
        ...base,
        kind: c.kind,
        arm: id(c.arm),
        measure: choice(c.measure, qualityMeasures),
        op: choice(c.op, ["gte", "lte"]),
        value: amount(c.value),
      };
    case "judge_effort":
    case "preference":
    case "reviewer_effort":
    case "retain":
    case "compare": {
      const pair = { ...base, arm: id(c.arm), against: id(c.against) };
      if (pair.arm === pair.against) {
        throw new InputError("Expected distinct arms");
      }
      if (c.kind === "judge_effort") {
        object(c, "id text kind arm against maeGain driftRatio");
        return {
          ...pair,
          kind: c.kind,
          maeGain: amount(c.maeGain),
          driftRatio: amount(c.driftRatio),
        };
      }
      if (c.kind === "preference") {
        object(c, "id text kind arm against model");
        return {
          ...pair,
          kind: c.kind,
          model: c.model === undefined ? undefined : text(c.model, "model"),
        };
      }
      if (c.kind === "reviewer_effort") {
        object(c, "id text kind arm against");
        return { ...pair, kind: c.kind };
      }
      if (c.kind === "retain") {
        object(c, "id text kind arm against");
        return { ...pair, kind: c.kind };
      }
      object(c, "id text kind arm against measure op margin scope");
      return {
        ...pair,
        kind: c.kind,
        measure: choice(c.measure, qualityMeasures),
        op: choice(c.op, ["gt", "lte", "gte"]),
        margin: amount(c.margin ?? 0),
        scope: choice(c.scope ?? "overall", ["overall", "any_model"]),
      };
    }
    default:
      throw new InputError("Unknown criterion kind");
  }
}
export function parseQuestion(raw: string) {
  const parts = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(raw);
  if (!parts) {
    throw new InputError("Expected question front matter");
  }
  return yaml(parts[1], (value) => {
    const q = object(
      value,
      "id title area purpose decision selector compare measures settle budget judgePolicy references referenceStatus quality ruleVersion",
    );
    const s = object(q.selector, "eval cases variants panel size changeKind");
    const range = s.size === undefined ? undefined : object(s.size, "min max");
    const size = range && {
      min: range.min === undefined ? 1 : positive(range.min, "min lines"),
      max: range.max === undefined ? 2_147_483 : positive(range.max, "max lines"),
    };
    if (size && size.min > size.max) {
      throw new InputError("Inverted case size range");
    }
    const c = object(q.compare, "by baseline");
    const settle = object(q.settle, "minCases minReps criteria profile");
    const variants = Array.isArray(s.variants)
      ? ids(s.variants)
      : { axes: parseAxes(object(s.variants, "axes").axes) };
    const cases = s.cases === "all" ? ("all" as const) : ids(s.cases);
    const panel = typeof s.panel === "string" ? id(s.panel) : ids(s.panel);
    const minCases = positive(settle.minCases, "minCases");
    if (cases !== "all" && cases.length < minCases) {
      throw new InputError("Too few selected cases for minCases");
    }
    // A profile describes each model. It has no rule to meet and so no criteria.
    const profile = settle.profile === true;
    if (
      settle.profile !== undefined &&
      (!profile ||
        (settle.criteria !== undefined && list(settle.criteria, criterion).length > 0) ||
        q.quality !== undefined ||
        c.by !== "model" ||
        typeof panel !== "string")
    ) {
      throw new InputError("A profile compares by model with one panel, and has no criteria");
    }
    const criteria = profile ? [] : items(settle.criteria, criterion, (v) => v.id);
    const pairwise = criteria.filter(
      (v) => v.kind === "preference" || v.kind === "reviewer_effort",
    );
    const config = q.quality === undefined ? null : object(q.quality, "panel minShare");
    const quality = config
      ? {
          panel: id(config.panel),
          minShare: amount(config.minShare),
        }
      : null;
    if (
      quality
        ? quality.minShare <= 0.5 || quality.minShare > 1 || pairwise.length !== criteria.length
        : pairwise.length > 0
    ) {
      throw new InputError("Expected a versioned majority preference rule");
    }
    for (const rule of pairwise) {
      if (
        rule.kind === "preference" &&
        !((c.by === "model" && !rule.model) || (c.by === "skill" && rule.model))
      ) {
        throw new InputError("Expected skill within one model or a model matchup");
      }
    }
    const judge = c.by === "judge";
    if (
      criteria.some((v) => (v.kind === "judge_effort") !== judge) ||
      (!judge && q.references !== undefined)
    ) {
      throw new InputError("Judge comparisons require judge_effort criteria and references");
    }
    if (judge) {
      if (
        q.purpose !== "calibrate" ||
        typeof panel !== "string" ||
        (q.judgePolicy ?? "all") !== "all"
      ) {
        throw new InputError("Judge calibration requires one panel and all judges");
      }
      unique(
        criteria.flatMap((v) => (v.kind === "judge_effort" ? [v.arm, v.against] : [])),
        (v) => v,
      );
    }
    const effort = criteria.filter((v) => v.kind === "reviewer_effort");
    if (effort.length) {
      if (effort.length !== criteria.length || c.by !== "variant") {
        throw new InputError("Reviewer effort requires setup pairs (by: variant)");
      }
      unique(
        effort.flatMap((rule) => [rule.arm, rule.against]),
        (v) => v,
      );
    }
    return {
      quality,
      ruleVersion:
        judge || quality || q.ruleVersion !== undefined
          ? positive(q.ruleVersion, "rule version")
          : null,
      id: id(q.id),
      judgePolicy: choice(q.judgePolicy === undefined ? "all" : q.judgePolicy, [
        "all",
        "cross-family",
      ]),
      title: text(q.title, "title"),
      area: id(q.area),
      purpose: choice(q.purpose, ["choose", "guard", "calibrate", "learn"]),
      decision: text(q.decision, "decision"),
      selector: {
        eval: id(s.eval),
        cases,
        variants,
        panel,
        size,
        changeKind: changeKind(s.changeKind),
      },
      compare: { by: id(c.by), baseline: c.baseline === undefined ? undefined : id(c.baseline) },
      referenceStatus: judge ? choice(q.referenceStatus, ["draft", "verified"]) : undefined,
      references: judge
        ? items(
            q.references,
            (x) => reference(x, q.referenceStatus === "verified"),
            (r) => r.run + "/" + r.trial,
          )
        : undefined,
      measures: items(
        q.measures,
        (v) => choice(v, judge ? judgeMeasures : measures),
        (v) => v,
      ),
      settle: {
        minCases,
        minReps: positive(settle.minReps, "minReps"),
        criteria,
        // Absent otherwise, so other questions read and print as they always have.
        ...(profile ? { profile } : {}),
      },
      budget:
        q.budget === undefined ? undefined : { maxUsd: amount(object(q.budget, "maxUsd").maxUsd) },
      body: parts[2].trim(),
    };
  });
}
export type Question = ReturnType<typeof parseQuestion>;
