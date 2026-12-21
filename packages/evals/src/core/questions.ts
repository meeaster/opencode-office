import {
  answer,
  measures,
  measureRows,
  preferenceReport,
  scoresByJudge,
  verdict,
} from "./question-report.ts";
import { caseRevision, packetDigest, sha256 } from "./identity.ts";
import { qualityEvidence } from "./quality.ts";
import { supportingAssessments } from "./assessments.ts";
import { comparisonWork } from "./comparison-work.ts";
import { effortData, evidence } from "./profiles.ts";
import { calibrate, judgeDecision, judgeMetrics } from "./calibration.ts";
import type { Calibration } from "./calibration.ts";
import { pairedReviews } from "./effort.ts";
import {
  exclusion,
  latestVotes,
  byJudge,
  judgeSet,
  judgeKey,
  trialVotes,
  findingsByJudge,
} from "./votes.ts";
import type { Vote } from "./votes.ts";
import { family } from "./audit.ts";
import { answerKeyVersion, promptVersion } from "./blind.ts";
import { recallSaturated } from "./saturation.ts";
import { confidence, compared } from "./confidence.ts";
import { modelName, modelIdentity } from "./model-name.ts";
import { splitVersions, versionNames, versionOf, versionReport } from "./versions.ts";
import type { VersionNames } from "./versions.ts";
import { trialKey } from "./matrix.ts";
import { link } from "./pairs.ts";
import { subjectCosts, judgeCosts } from "./costs.ts";
import type { RunSnapshot } from "./audit.ts";
import type { Question } from "./question-schema.ts";
import type { Case, Variant, Id, Panel, Score, Trial } from "./types.ts";

export type Catalog = {
  references?: Map<Id, string>;
  cases: Array<Case>;
  variants: Array<Variant>;
  panels: Array<Panel>;
};
export type Row = {
  calibration?: Calibration;
  characters?: number;
  run: Id;
  trial: Trial;
  model: string;
  key: Id;
  task: Case;
  billed?: Array<Vote>;
  votes: Array<Vote>;
};
export type Criterion = Question["settle"]["criteria"][number];
type Result = "met" | "not_met" | "insufficient";
function mean(values: Array<number>) {
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
}
export function axis(v: Variant, key: string) {
  return v.axes && Object.hasOwn(v.axes, key) ? v.axes[key] : v.id;
}
export function matches(q: Question, v: Variant) {
  const filter = q.selector.variants;
  return Array.isArray(filter)
    ? filter.includes(v.id)
    : Object.entries(filter.axes).every(
        ([k, value]) => v.axes && Object.hasOwn(v.axes, k) && v.axes[k] === value,
      );
}
export function includesCase(q: Question, task: Case) {
  const { size, cases, changeKind } = q.selector;
  return (
    (!changeKind || task.changeKind === changeKind) &&
    (cases === "all" || cases.includes(task.id)) &&
    (!size || (task.size !== undefined && task.size >= size.min && task.size <= size.max))
  );
}
export function historicalCase(task: Case, cases: ReadonlyArray<Case>) {
  const match = cases.find((c) => caseRevision(c) === caseRevision(task));
  return match
    ? {
        ...task,
        expect: match.expect,
        rubric: match.rubric,
      }
    : task;
}
export function eligibleJudge(q: Question, subject: string, judge: string) {
  return q.judgePolicy === "all" || family(subject) !== family(judge);
}
export function reviewDigests(trials: ReadonlyArray<Trial>) {
  return new Map(
    trials.flatMap((t) => (t.reviewDigest ? [[trialKey(t), t.reviewDigest] as const] : [])),
  );
}
export function ordinaryVotes(
  votes: Array<Vote>,
  task: Case,
  panels: ReadonlyArray<Panel>,
  reviews: ReadonlyMap<string, string>,
  references?: ReadonlyMap<Id, string>,
) {
  const revision = {
    answerKeyVersion: answerKeyVersion(task.expect),
    promptVersion: promptVersion(task.rubric),
  };
  return latestVotes(
    votes.filter(({ grade }) =>
      panels.some((panel) => {
        const processRef = references?.get(panel.id) ?? "";
        if (panel.processReference && !references?.has(panel.id)) {
          return false;
        }
        const target = { ...revision, processRef: sha256(processRef) };
        const packet = packetDigest(task, grade.unblind, reviews, target);
        return panel.judges.some(
          (judge) => !exclusion(grade, { ...target, judge, packetDigest: packet }),
        );
      }),
    ),
    (v) => v.grade,
  );
}
export function select(q: Question, runs: ReadonlyArray<RunSnapshot>, catalog: Catalog) {
  return selectReviews(q, runs, catalog).rows;
}
/** The reviews that answer a question, and those by an earlier version of the same alias. */
function selectReviews(q: Question, runs: ReadonlyArray<RunSnapshot>, catalog: Catalog) {
  const rows: Array<Row> = [];
  const panels = catalog.panels.filter((p) => [q.selector.panel].flat().includes(p.id));
  for (const run of runs) {
    if (run.spec.eval !== q.selector.eval) {
      continue;
    }
    const votes = trialVotes(run.grades);
    const reviews = reviewDigests(run.trials);
    for (const trial of run.trials) {
      if (trial.outcome.status !== "completed") {
        continue;
      }
      const task = run.spec.cases.find((c) => c.id === trial.caseId);
      const variant = run.spec.variants.find((v) => v.id === trial.variantId);
      if (!task || !variant) {
        continue;
      }

      const enriched = historicalCase(task, catalog.cases);
      if (!matches(q, variant) || !includesCase(q, enriched)) {
        continue;
      }
      if (catalog.cases.some((c) => c.id === task.id && caseRevision(c) !== caseRevision(task))) {
        continue;
      }
      const current = ordinaryVotes(
        votes.get(trialKey(trial)) ?? [],
        enriched,
        panels,
        reviews,
        catalog.references,
      );
      rows.push({
        run: run.runId,
        characters: run.characters?.get(trialKey(trial)),
        trial,
        task: enriched,
        model: variant.model,
        key: axis(variant, q.compare.by),
        billed: q.judgePolicy === "cross-family" ? current : undefined,
        votes: current.filter((vote) => eligibleJudge(q, variant.model, vote.grade.judge.model)),
      });
    }
  }
  // Judge questions use reviews only as material to grade.
  return q.references ? { rows, older: [] } : splitVersions(rows);
}
export function saturatedCases(rows: Array<Row>) {
  const cases = new Set<Id>();
  for (const [key, group] of Map.groupBy(rows, (r) => r.task.id)) {
    if (recallSaturated(group)) {
      cases.add(key);
    }
  }
  return cases;
}
export function recorded({ task }: Row, score: Score) {
  const e = task.expect;
  if (!e || !score.defects) {
    return false;
  }
  const defects = e.kind === "clean" ? [] : e.defects;
  return (
    score.defects.length === defects.length &&
    defects.every((d) => score.defects?.some((t) => t.id === d.id))
  );
}
function defectCalls(rows: Array<Row>) {
  return rows.flatMap((r) =>
    findingsByJudge(r.votes, (score) =>
      recorded(r, score) ? (score.defects?.map((d) => Number(d.found)) ?? []) : [],
    ),
  );
}
function alarmGrades(rows: Array<Row>, important = false) {
  return rows.flatMap((r) =>
    r.task.expect?.kind === "clean"
      ? findingsByJudge(r.votes, (score) =>
          recorded(r, score) && score.falseAlarms
            ? [score.falseAlarms.filter((a) => !important || a.severity === "important").length]
            : [],
        )
      : [],
  );
}
function alarms(rows: Array<Row>, important = false) {
  return mean(alarmGrades(rows, important));
}
function summarize(key: Id, rows: Array<Row>) {
  const counts = [...Map.groupBy(rows, (r) => r.task.id).values()].map((items) => items.length);
  const costs = subjectCosts(rows.map((r) => r.trial));
  const judgeTotals = judgeCosts([
    ...new Set(rows.flatMap((r) => (r.billed ?? r.votes).map((v) => v.grade))),
  ]);
  const times = rows.flatMap((r) => {
    const paid = r.billed ?? r.votes;
    if (!paid.length || paid.some((v) => v.grade.wallMs === null)) {
      return [];
    }
    return [paid.reduce((n, v) => n + (v.grade.wallMs ?? 0) / v.grade.scores.length, 0)];
  });
  const judge = rows.map((r) => {
    const paid = r.billed ?? r.votes;
    if (!paid.length) {
      return null;
    }
    let sum = 0;
    for (const { grade } of paid) {
      const { costPerVote } = judgeCosts([grade]);
      if (costPerVote === null) {
        return null;
      }
      sum += costPerVote;
    }
    return sum;
  });
  return {
    key,
    usageWindowShare: null,
    usageWindowShareReason: "Provider usage window not captured",
    n: rows.length,
    wallMsPerTrial: mean(rows.map((r) => r.trial.outcome.wallMs)),
    importantFalseAlarmsPerClean: alarms(rows, true),
    eligibleVotes: rows.reduce((sum, r) => sum + byJudge(r.votes).length, 0),
    cases: counts.length,
    reps: counts.length ? Math.min(...counts) : 0,
    score: mean(rows.flatMap((r) => byJudge(r.votes).map((v) => v.score))),
    defectRecall: mean(defectCalls(rows)),
    falseAlarmsPerClean: alarms(rows),
    billing: costs.cost.billing,
    judgeBilling: judgeTotals.cost.billing,
    partial: costs.cost.partial,
    judgePartial: judgeTotals.cost.partial || judge.includes(null),
    costPerTrial: costs.costPerTrial,
    judgeTimeReviews: times.length,
    judgeTimePartial: times.length < rows.length,
    judgeTimePerTrial: mean(times),
    judgeCostReviews: judge.filter((v) => v !== null).length,
    judgeCostPerTrial: mean(judge.filter((v) => v !== null)),
  };
}
function measure(rows: Array<Row>, name: Question["measures"][number]) {
  if (!rows.length) {
    return null;
  }
  if (name === "score") {
    return mean(rows.flatMap((r) => byJudge(r.votes).map((v) => v.score)));
  }
  const a = summarize(rows[0].key, rows);
  switch (name) {
    case "defect_recall":
      return a.defectRecall;
    case "false_alarms":
      return a.falseAlarmsPerClean;
    case "important_false_alarms":
      return alarms(rows, true);
    default:
      return null;
  }
}
function threshold(
  rule: Extract<Criterion, { kind: "threshold" }>,
  rows: Array<Row>,
  result: Result,
  sufficient: boolean,
) {
  const recall = rule.measure === "defect_recall";
  const label = recall
    ? "Bugs caught"
    : rule.measure === "important_false_alarms"
      ? "Important false alarms"
      : rule.measure === "false_alarms"
        ? "False alarms"
        : "Score";
  const format = (v: number) =>
    recall
      ? `${Number((100 * v).toFixed(2))}%`
      : `${Number(v.toFixed(4))}${rule.measure.endsWith("alarms") ? " per clean case" : ""}`;
  const value = measure(rows, rule.measure);
  const sample = (r: Row) =>
    recall ? defectCalls([r]) : rule.measure === "score" ? byJudge(r.votes) : alarmGrades([r]);
  const counts = rows.flatMap((r) => sample(r).length || []);
  const reviews = counts.length;
  const n = counts.reduce((a, b) => a + b, 0);
  const unit = recall ? "defect call" : "grade";
  const status =
    result === "insufficient"
      ? "Unscored"
      : sufficient
        ? result === "met"
          ? "Target met"
          : "Outside target"
        : result === "met"
          ? "Provisionally within target"
          : "Provisionally outside target";
  return {
    status,
    reviews,
    n,
    sample: `${reviews} review${reviews === 1 ? "" : "s"} · ${n} ${unit}${n === 1 ? "" : "s"}`,
    label,
    shortGoal: `Goal ${rule.op === "gte" ? "≥" : "≤"}${format(rule.value)}`,
    goal: `${rule.op === "gte" ? "at least" : "at most"} ${format(rule.value)}`,
    observed: value === null ? "Unscored" : format(value),
  };
}

function check(c: Criterion, groups: Map<Id, Array<Row>>, name: VersionNames["name"]) {
  function result(pass: boolean | null, detail: string, winner?: Id) {
    const outcome: Result = pass === null ? "insufficient" : pass ? "met" : "not_met";
    return { id: c.id, text: c.text, result: outcome, detail, winner };
  }
  const missing = result(null, "Unscored");
  if (c.kind === "judge_effort") {
    const d = judgeDecision(c, groups);
    return d ? result(d.pass, d.detail) : missing;
  }
  const left = groups.get(c.arm) ?? [];
  if (c.kind === "threshold") {
    const value = measure(left, c.measure);
    return value === null
      ? missing
      : result(
          c.op === "gte" ? value >= c.value : value <= c.value,
          `${c.arm}: ${value.toFixed(4)} ${c.op === "gte" ? "≥" : "≤"} ${c.value}`,
        );
  }
  const right = groups.get(c.against) ?? [];
  if (!left.length || !right.length) {
    return missing;
  }
  if (c.kind === "reviewer_effort" || c.kind === "preference") {
    return missing;
  }
  if (c.kind === "retain") {
    const catches = (rows: Array<Row>) =>
      rows.flatMap((r) =>
        r.votes.flatMap(({ score }) =>
          recorded(r, score)
            ? (score.defects?.map((d) => ({
                key: `${name(r.model)} ${r.task.id}/${d.id}`,
                found: d.found,
              })) ?? [])
            : [],
        ),
      );
    const base = catches(right),
      candidate = catches(left);
    if (!base.length || base.some((d) => !candidate.some((a) => a.key === d.key))) {
      return missing;
    }
    const found = new Set(candidate.flatMap((d) => (d.found ? [d.key] : [])));
    const lost = [...new Set(base.flatMap((d) => (d.found && !found.has(d.key) ? [d.key] : [])))];
    return result(
      !lost.length,
      lost.length ? `Lost: ${lost.join(", ")}` : "All baseline detections retained.",
    );
  }
  const models = c.scope === "any_model" ? [...new Set(left.map((r) => r.model))] : [undefined];
  const pairs = models.flatMap((model) => {
    const filter = (r: Row) => !model || r.model === model;
    const a = measure(left.filter(filter), c.measure),
      b = measure(right.filter(filter), c.measure);
    if (a === null || b === null) {
      return [];
    }
    return [
      {
        pass:
          c.op === "lte" ? a <= b - c.margin : c.op === "gt" ? a > b + c.margin : a >= b + c.margin,
        detail: `${model ? `${name(model)}: ` : ""}${c.arm} ${a.toFixed(3)} vs ${c.against} ${b.toFixed(3)}`,
      },
    ];
  });
  return pairs.length
    ? result(
        pairs.some((p) => p.pass),
        pairs.map((p) => p.detail).join("; "),
      )
    : missing;
}

function matchedRepetitions(rule: Criterion, groups: Map<Id, Array<Row>>, keys: Set<Id>) {
  const byArm = compared(rule, keys).map((key) => groups.get(key) ?? []);
  const byModel = rule.kind === "compare" && rule.scope === "any_model";
  const models = byModel ? [...new Set(byArm.flat().map((r) => r.model))] : [undefined];
  return models.map((model) => {
    const counts = byArm.map((rows) =>
      Map.groupBy(
        rows.filter((r) => !model || model === r.model),
        (r) => r.task.id,
      ),
    );
    const reps = [...counts[0].keys()].map((id) =>
      Math.min(...counts.map((group) => group.get(id)?.length ?? 0)),
    );
    return { model, reps };
  });
}

function count(n: number, unit: string) {
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}

function ruleProgress(
  q: Question,
  rule: Criterion,
  matched: ReturnType<typeof matchedRepetitions>,
  name: VersionNames["name"],
) {
  const { minCases, minReps, criteria } = q.settle;
  const pair = "against" in rule;
  const unit = pair ? "matched rep" : "graded review";
  const required = minCases * minReps;
  const groups = matched.length ? matched : [{ model: undefined, reps: [] }];
  return groups.map(({ model, reps }) => {
    // Extra repetitions of one case cannot fill a different case's quota.
    const best = reps.toSorted((a, b) => b - a).slice(0, minCases);
    const done = best.reduce((sum, n) => sum + Math.min(n, minReps), 0);
    const label = [
      criteria.length > 1 ? (pair ? `${rule.arm} vs ${rule.against}` : rule.arm) : null,
      matched.length > 1 && model ? name(model) : null,
    ]
      .filter(Boolean)
      .join(" · ");
    const represented = count(reps.filter((n) => n > 0).length, "case");
    const complete = reps.filter((n) => n >= minReps).length;
    const prefix = label ? `${label}: ` : "";
    return {
      summary: `${prefix}${done}/${count(required, unit)} · ${represented}`,
      fraction: done / required,
      detail: `${prefix}${count(complete, "case")} complete · ${count(required - done, unit)} left`,
    };
  });
}

function coverageReport(q: Question, rows: ReturnType<typeof ruleProgress>, labels: Array<string>) {
  const { variants } = q.selector;
  const scope = Array.isArray(variants)
    ? variants.length === labels.length && variants.every((id) => labels.includes(id))
      ? null
      : `Selected: ${variants.join(", ")}`
    : `Setups: ${
        Object.entries(variants.axes)
          .map(([k, v]) => `${k} = ${v}`)
          .join(", ") || "all"
      }`;
  const { minCases, minReps } = q.settle;
  return {
    scope,
    minimum: `Minimum: ${count(minCases, "distinct case")} × ${count(minReps, "repetition")}`,
    rows: [...new Map(rows.map((row) => [row.summary, row])).values()],
  };
}

function scoreGoal(
  q: Question,
  arms: Array<{
    key: Id;
    displayName: string;
    models: Array<{ model: string }>;
    score: number | null;
  }>,
) {
  const [rule] = q.settle.criteria;
  if (
    q.settle.criteria.length !== 1 ||
    rule.kind !== "compare" ||
    rule.measure !== "score" ||
    arms.length !== 2 ||
    arms.some((a) => a.score === null)
  ) {
    return undefined;
  }
  // A pooled score cannot stand in for a within-model comparison.
  if (
    rule.scope === "any_model" &&
    new Set(arms.flatMap((a) => a.models.map((m) => m.model))).size !== 1
  ) {
    return undefined;
  }
  const left = arms.find((a) => a.key === rule.arm);
  const right = arms.find((a) => a.key === rule.against);
  if (!left || !right) {
    return undefined;
  }
  const op = rule.op === "gt" ? ">" : rule.op === "gte" ? "≥" : "≤";
  const margin = rule.margin ? ` ${rule.op === "lte" ? "−" : "+"} ${rule.margin}` : "";
  return `Score goal: ${left.displayName} ${op} ${right.displayName}${margin}`;
}

function reviewerCoverage(
  rule: Extract<Criterion, { kind: "reviewer_effort" }>,
  ready: Array<Row>,
  catalog: Catalog,
) {
  const variants = [rule.arm, rule.against].map((key) =>
    catalog.variants.find((v) => v.id === key),
  );
  const [high, medium] = variants;
  if (
    !high ||
    !medium ||
    high.model.split("#")[0] !== medium.model.split("#")[0] ||
    high.axes?.effort !== "high" ||
    medium.axes?.effort !== "medium" ||
    high.axes.skill !== medium.axes.skill
  ) {
    throw Error("Expected same-model high and medium arms with matching skill");
  }
  const existing = ready.filter(
    (r) =>
      [high, medium].some((v) => r.key === v.id && r.model === v.model) &&
      r.votes.length &&
      r.votes.every((v) => recorded(r, v.score) && v.score.falseAlarms),
  );
  return pairedReviews(existing, rule);
}
export function evaluateQuestion(
  question: Question,
  snapshots: ReadonlyArray<RunSnapshot>,
  catalog: Catalog,
) {
  const q = question,
    { rows: reviews, older } = selectReviews(q, snapshots, catalog);
  const slots = [...judgeSet(catalog.panels, [q.selector.panel].flat()).values()];
  const history = snapshots.filter((r) => r.spec.eval === q.selector.eval);
  const calibration = q.references ? calibrate(q, reviews, slots, history) : undefined;
  const rows: Array<Row> = calibration?.rows ?? reviews;
  const graded = [...new Set(rows.flatMap((r) => r.votes.map((v) => v.grade)))].map((g) => ({
    model: g.judge.model,
    version: versionOf(g),
  }));
  const names = versionNames(
    calibration ? graded : rows.map((r) => ({ model: r.model, version: versionOf(r.trial) })),
  );
  const effort = q.settle.criteria.filter((c) => c.kind === "reviewer_effort");
  const ready = calibration
    ? calibration.paired
    : rows.filter(
        (r) =>
          r.votes.length &&
          slots.every(
            (j) =>
              !eligibleJudge(q, r.model, j.model) ||
              r.votes.some((v) => judgeKey(v.grade.judge) === judgeKey(j)),
          ),
      );

  const paired: Array<Row> =
    calibration?.paired ??
    (effort.length ? effort.flatMap((rule) => reviewerCoverage(rule, ready, catalog)) : rows);
  const runs = [...new Set(rows.map((r) => r.run))];
  const observedGroups = Map.groupBy(rows, (r) => r.key);
  if (calibration) {
    for (const j of slots) {
      if (!observedGroups.has(j.id)) {
        observedGroups.set(j.id, []);
      }
    }
  }
  const groups =
    calibration || effort.length
      ? Map.groupBy(paired, (r) => r.key)
      : Map.groupBy(
          rows.filter((r) => r.votes.length),
          (r) => r.key,
        );
  if (effort.length) {
    for (const rule of effort) {
      for (const key of [rule.arm, rule.against]) {
        if (!observedGroups.has(key)) {
          observedGroups.set(key, []);
        }
      }
    }
  }
  const arms = [...observedGroups]
    .map(([key, items]) => {
      const models = [...new Set(items.map((r) => r.model))].map(names.identity);
      const variant = effort.length ? catalog.variants.find((v) => v.id === key) : undefined;
      if (variant && !models.length) {
        models.push(modelIdentity(variant.model));
      }
      const metrics = calibration ? judgeMetrics(items) : undefined;
      const arm = summarize(key, calibration ? [] : items);
      if (metrics) {
        const slot = slots.find((j) => j.id === key);
        if (slot && !models.length) {
          models.push({ model: slot.model, displayName: modelName(slot.model) });
        }
        const costs = judgeCosts([...new Set(items.flatMap((r) => r.votes.map((v) => v.grade)))]);
        arm.judgeBilling = costs.cost.billing;
        arm.judgePartial = costs.cost.partial;
        arm.n = items.length;
        arm.eligibleVotes = items.length;
        const counts = [...Map.groupBy(items, (r) => r.task.id).values()];
        arm.cases = counts.length;
        arm.reps = counts.length ? Math.min(...counts.map((group) => group.length)) : 0;
        arm.score = mean(items.map((r) => byJudge(r.votes)[0].score));
        arm.judgeCostPerTrial = metrics.costPerVote;
      }
      const observed = calibration || q.quality ? undefined : measures(items);
      return {
        measures: observed,
        measureRows:
          observed &&
          measureRows(
            observed,
            arm,
            arm.importantFalseAlarmsPerClean,
            alarmGrades(items, true).length,
            {
              value: arm.defectRecall,
              n: defectCalls(items).length,
            },
          ),
        judgeMetrics: metrics,
        ...arm,
        displayName:
          calibration || effort.length || q.compare.by === "model"
            ? models.map((m) => m.displayName).join(", ")
            : key,
        models,
      };
    })
    .sort((a, b) => a.key.localeCompare(b.key));
  function display(key: string) {
    if (q.quality && q.compare.by === "skill" && key === "none") {
      return "No skill";
    }
    const arm = arms.find((a) => a.key === key);
    if (arm?.displayName) {
      return arm.displayName;
    }
    const variant = catalog.variants.find((v) => matches(q, v) && axis(v, q.compare.by) === key);
    return variant && q.compare.by === "model" ? modelName(variant.model) : key;
  }
  const { criteria: rules, minCases, minReps } = q.settle;
  const required = new Set(q.measures);
  const keys = new Set(observedGroups.keys());
  if (Array.isArray(q.selector.variants)) {
    for (const variant of q.selector.variants) {
      if (
        !catalog.variants.some((v) => v.id === variant) &&
        !rows.some((r) => r.trial.variantId === variant)
      ) {
        keys.add(variant);
      }
    }
  }
  if (q.compare.baseline) {
    keys.add(q.compare.baseline);
  }
  for (const v of catalog.variants) {
    if (matches(q, v)) {
      keys.add(axis(v, q.compare.by));
    }
  }
  for (const rule of rules) {
    if ("arm" in rule) {
      keys.add(rule.arm);
    }
    if ("against" in rule) {
      keys.add(rule.against);
    }
    if ("measure" in rule) {
      required.add(rule.measure);
    }
    if (rule.kind === "retain") {
      required.add("defect_recall");
    }
  }
  const needsBugs = required.has("defect_recall"),
    needsClean = required.has("false_alarms") || required.has("important_false_alarms");
  const needsVotes = needsBugs || needsClean || required.has("score");
  const cases = new Set(
    q.selector.cases === "all" || q.selector.size || q.selector.changeKind
      ? [
          ...catalog.cases.flatMap((c) => (includesCase(q, c) ? [c.id] : [])),
          ...rows.map((r) => r.task.id),
        ]
      : q.selector.cases,
  );
  const saturated = needsBugs ? saturatedCases(rows) : new Set<Id>();

  const observed = [
    ...new Set(rows.flatMap((r) => (r.billed ?? r.votes).map((v) => v.grade))),
  ].filter((g) => g.status !== "quota_exhausted" && g.metrics);
  const { costPerVote: vote, cost: judgeCost } = judgeCosts(observed);
  const { costPerTrial: subject, cost: subjectCost } = subjectCosts(rows.map((r) => r.trial));
  const billing =
    needsVotes && judgeCost.billing !== subjectCost.billing
      ? judgeCost.billing === "unknown" || subjectCost.billing === "unknown"
        ? "unknown"
        : "mixed"
      : subjectCost.billing;
  const price =
    subject === null || (needsVotes && vote === null)
      ? null
      : subject + (needsVotes ? (vote ?? 0) * slots.length : 0);
  const gaps: Array<{
    text: string;
    estUsd: number | null;
    billing: string;
    kind?: string;
    count?: number;
  }> = [];
  function gap(text: string, count = 0, rate = price, mode = billing) {
    gaps.push({
      text,
      billing: count ? mode : "unknown",
      estUsd: !count ? 0 : rate === null ? null : count * rate,
    });
  }
  const quality = qualityEvidence(q, reviews, catalog, snapshots, display);
  const work = quality
    ? comparisonWork(q, quality.groups, reviews, catalog, history, slots, cases)
    : undefined;
  let missingReviews = 0,
    unconfirmed = 0,
    gradeCount = 0;
  if (calibration) {
    gaps.push(...calibration.gaps);
  } else if (work) {
    gaps.push(...work.gaps);
  } else {
    const minArms = 1;
    const totalArms = Math.max(keys.size, minArms);
    const missingCases = Math.max(0, minCases - cases.size);
    if (missingCases) {
      gap(
        `Add ${count(missingCases, "case")} to reach ${minCases}.`,
        missingCases * totalArms * minReps,
      );
    }
    if (keys.size < minArms) {
      gap(
        `Add another ${q.compare.by} for comparison.`,
        (minArms - keys.size) * cases.size * minReps,
      );
    }
    for (const key of keys) {
      const items = observedGroups.get(key) ?? [];
      const missing = [...cases].reduce(
        (n, k) =>
          n +
          (saturated.has(k)
            ? 0
            : Math.max(0, minReps - items.filter((r) => r.task.id === k).length)),
        0,
      );
      missingReviews += missing;
      if (!items.length) {
        gap(`Missing arm: ${display(key)}.`, missing);
      } else if (missing) {
        gap(
          `${display(key)}: add ${missing} ${missing === 1 ? "trial" : "trials"} to reach ${minReps} per case.`,
          missing,
        );
      }
    }
    if (needsBugs || needsClean) {
      const tasks = [...cases].map(
        (k) => rows.find((r) => r.task.id === k)?.task ?? catalog.cases.find((c) => c.id === k),
      );
      if (tasks.some((t) => !t?.expect) || rows.some((r) => !r.task.expect)) {
        gap("Define missing case expectations.");
      }
      if (needsBugs && !tasks.some((t) => t?.expect?.kind === "defects")) {
        gap("Include a known-defect case.");
      }
      if (needsClean && !tasks.some((t) => t?.expect?.kind === "clean")) {
        gap("Include a clean case.");
      }
      for (const task of tasks) {
        if (needsClean && task?.expect?.kind === "clean" && task.expect.provisional) {
          unconfirmed++;
          gap(`Confirm provisional clean case: ${task.id}.`);
        }
      }
    }
    let missingVotes = 0;
    if (needsVotes || q.judgePolicy === "cross-family") {
      let missingNeutral = 0,
        neutralSlots = 0;
      for (const r of rows) {
        let missing = 0;
        const structured = r.task.expect?.kind === "clean" ? needsClean : needsBugs;
        for (const slot of slots) {
          if (slot.model && !eligibleJudge(q, r.model, slot.model)) {
            continue;
          }
          if (
            !r.votes.some(
              (v) =>
                judgeKey(v.grade.judge) === judgeKey(slot) && (!structured || recorded(r, v.score)),
            )
          ) {
            missing++;
          }
        }
        if (q.judgePolicy === "cross-family" && !r.votes.length) {
          missingNeutral++;
          neutralSlots += Math.max(1, missing);
        } else {
          missingVotes += missing;
        }
      }
      gradeCount = missingVotes + neutralSlots;
      if (missingNeutral) {
        gap(
          `Each trial without an eligible vote needs a neutral judge (${missingNeutral} affected).`,
          neutralSlots,
          vote,
          judgeCost.billing,
        );
      }
    }
    if (missingVotes) {
      gap(
        `Missing ${count(missingVotes, needsBugs || needsClean ? "trusted defect/false-alarm vote" : "trusted vote")}.`,
        missingVotes,
        vote,
        judgeCost.billing,
      );
    }
  }

  const { criteria: ratings, overall } =
    (quality
      ? { criteria: quality.criteria.map((c) => c.confidence), overall: quality.overall }
      : null) ??
    confidence(q, paired, keys, (rule, sample) => {
      const { result, winner } = check(rule, sample, names.name);
      return result === "insufficient" ? null : (winner ?? result);
    });
  const progress: ReturnType<typeof ruleProgress> = [];
  const completeGroups = calibration || effort.length ? groups : Map.groupBy(ready, (r) => r.key);
  const criteria =
    quality?.criteria ??
    rules.map((rule, i) => {
      const { id, text, result, detail: raw, winner } = check(rule, groups, names.name);
      const named =
        winner && q.compare.by === "model" ? arms.find((a) => a.key === winner) : undefined;
      const detail = named ? raw.replace(named.key, () => named.displayName) : raw;
      const matched = matchedRepetitions(rule, completeGroups, keys);
      const enough =
        matched.length > 0 &&
        matched.every(({ reps }) => reps.filter((n) => n >= minReps).length >= minCases);
      if (!calibration) {
        progress.push(...ruleProgress(q, rule, matched, names.name));
      }
      const target =
        rule.kind === "threshold"
          ? threshold(rule, groups.get(rule.arm) ?? [], result, enough)
          : undefined;
      const item = { id, text, result, detail, confidence: ratings[i], target };
      if (!enough) {
        if (!gaps.length) {
          gap(
            `Need ${count(minCases, "matched case")} × ${count(minReps, "repetition")} for ${rule.id}.`,
          );
        }
        if (item.result === "insufficient") {
          return item;
        }
        return {
          ...item,
          result: "insufficient" as const,
          leaning: item.result === "met" ? ("toward_met" as const) : ("toward_not_met" as const),
        };
      }
      if (item.result === "insufficient" && !gaps.length) {
        gap(`Missing matched evidence: ${rule.id}.`);
      }
      return item;
    });
  const status = (quality ? criteria.some((c) => c.result === "insufficient") : gaps.length)
    ? "insufficient"
    : quality && q.compare.by === "model"
      ? quality.winner
        ? "met"
        : "not_met"
      : criteria.every((c) => c.result === "met")
        ? "met"
        : criteria.every((c) => c.result === "not_met")
          ? "not_met"
          : "mixed";
  const unscored = criteria.some(
    (c) => c.result === "insufficient" && !("leaning" in c && c.leaning),
  );
  const directions = new Set(
    criteria.map((c) =>
      c.result === "met"
        ? ("toward_met" as const)
        : c.result === "not_met"
          ? ("toward_not_met" as const)
          : "leaning" in c
            ? c.leaning
            : null,
    ),
  );
  const leaning =
    unscored || !criteria.some((c) => c.result === "insufficient")
      ? null
      : directions.size > 1
        ? ("mixed" as const)
        : (directions.values().next().value ?? null);
  const incompleteRule =
    unscored && criteria.some((c) => c.result !== "insufficient" || ("leaning" in c && c.leaning));
  const votes = arms.reduce((n, a) => n + a.eligibleVotes, 0);
  const trials = arms.reduce((n, a) => n + a.n, 0);
  const passed = criteria.filter((c) => c.result === "met").length;
  const needs = [
    missingReviews && count(missingReviews, "review"),
    gradeCount && count(gradeCount, "judge vote"),
    unconfirmed && `${count(unconfirmed, "clean case")} to confirm`,
  ]
    .filter(Boolean)
    .join(" · ");
  const ordinaryState =
    incompleteRule && status === "insufficient"
      ? "Too early · no overall lean"
      : status === "mixed" && calibration
        ? "Varies by judge"
        : answer({ result: status === "mixed" ? "not_met" : status, leaning });
  const report = quality
    ? preferenceReport(
        q,
        quality,
        reviews,
        display,
        (key) =>
          catalog.variants.find(
            (v) => matches(q, v) && (v.id === key || axis(v, q.compare.by) === key),
          )?.model ?? null,
      )
    : {
        quality: null,
        state: ordinaryState,
        verdict: verdict(
          status,
          ordinaryState,
          incompleteRule
            ? "No overall lean"
            : leaning === "toward_met"
              ? "Leaning yes"
              : leaning === "toward_not_met"
                ? "Leaning no"
                : null,
        ),
        headline: calibration
          ? `${q.referenceStatus === "draft" ? "Draft key · " : ""}${calibration.paired.length ? count(calibration.paired.length, "matched grade") : "No paired grades yet"}`
          : votes
            ? `${criteria.filter((c) => c.result !== "insufficient").length} of ${criteria.length} target${criteria.length === 1 ? "" : "s"} settled · ${votes} grade${votes === 1 ? "" : "s"}`
            : `${count(trials, "review")} · no eligible grades yet`,
        missing: !gaps.length
          ? null
          : calibration
            ? "More matched grades needed."
            : [
                needs && `On current cases: ${needs} needed.`,
                minCases > cases.size && `Add ${count(minCases - cases.size, "distinct case")}.`,
              ]
                .filter(Boolean)
                .join("\n") || gaps[0].text,
      };
  if (quality && incompleteRule && report.verdict.result === "insufficient") {
    report.state = "Too early · no overall lean";
    report.verdict = verdict("insufficient", report.state, "No overall lean");
  }
  return {
    ...report,
    assessments:
      quality && !calibration
        ? supportingAssessments(q, quality.groups, reviews, catalog, snapshots, slots)
        : undefined,
    gapCounts:
      quality || calibration
        ? undefined
        : { reviews: missingReviews, judgeVotes: gradeCount, cleanConfirmations: unconfirmed },
    targets: {
      passed,
      grades: votes,
      sample: count(votes, "grade"),
      total: criteria.length,
      coverage:
        calibration || quality
          ? undefined
          : coverageReport(
              q,
              progress,
              arms.map((a) => a.displayName),
            ),
      scoreGoal: calibration || quality ? undefined : scoreGoal(q, arms),
    },
    pairedGrades: calibration?.paired.length,
    ...effortData(
      q,
      catalog,
      slots,
      rows,
      groups,
      criteria,
      arms,
      work?.missingReviews ?? new Map(),
      names,
    ),
    ...versionReport(
      calibration ? [] : reviews,
      older,
      [
        ...graded,
        ...(quality?.groups ?? []).flatMap((g) =>
          g.pairs.flatMap((p) =>
            p.votes.map((v) => ({ model: v.judge.model, version: v.version })),
          ),
        ),
      ],
      link,
      snapshots.flatMap((r) => r.pairs ?? []),
    ),
    optionalGrades: work?.optionalGrades,
    evidence: evidence(rows),
    leaning,
    referencedReviews: calibration
      ? new Set(rows.map((r) => r.run + "/" + trialKey(r.trial))).size
      : undefined,
    byJudge: quality ? undefined : scoresByJudge(rows, slots, reviews),
    judgePolicy: q.judgePolicy,
    confidence: overall,
    question,
    arms,
    criteria,
    status,
    gaps,
    runs,
  };
}
export type QuestionDetail = ReturnType<typeof evaluateQuestion>;
function gapBilling(gaps: QuestionDetail["gaps"]) {
  const modes = new Set(gaps.flatMap((g) => (g.estUsd !== 0 ? [g.billing] : [])));
  return modes.size > 1 ? "mixed" : (modes.values().next().value ?? "unknown");
}
export function summary(d: QuestionDetail) {
  const { id, title, area, purpose } = d.question;
  const evidence = {
    runs: d.runs.length,
    trials: d.referencedReviews ?? d.arms.reduce((n, a) => n + a.n, 0),
  };
  const estUsd = d.gaps.some((g) => g.estUsd === null)
    ? null
    : d.gaps.reduce((n, g) => n + (g.estUsd ?? 0), 0);
  return {
    id,
    title,
    area,
    purpose,
    confidence: d.confidence,
    role: d.role,
    state: d.state,
    verdict: d.verdict,
    leaning: d.leaning,
    status: d.status,
    headline: d.headline,
    gaps: { count: d.gaps.length, estUsd, billing: gapBilling(d.gaps) },
    evidence,
  };
}
function usd(n: number | null, mode: string, partial = false) {
  if (n === null) {
    return "unknown";
  }
  const label =
    mode === "subscription"
      ? "API equiv."
      : mode === "api"
        ? "est. spend"
        : mode === "mixed"
          ? "mixed"
          : "";
  return [`$${n.toFixed(4)}`, label, partial ? "(partial)" : ""].filter(Boolean).join(" ");
}
export function formatQuestions(details: Array<QuestionDetail>, single: boolean) {
  if (!single) {
    return [
      "Question | Status | Confidence | Runs | Trials | Gaps | Est. USD",
      "---|---|---:|---:|---:|---:|---:",
      ...details.map((d) => {
        const s = summary(d);
        return [
          s.id,
          s.state,
          `${s.confidence.value}/100`,
          s.evidence.runs,
          s.evidence.trials,
          s.gaps.count,
          usd(s.gaps.estUsd, s.gaps.billing),
        ].join(" | ");
      }),
    ].join("\n");
  }
  const d = details[0];
  return [
    `# ${d.question.title} — ${d.state}`,
    `Confidence: ${d.confidence.value}/100 · ${d.confidence.limitedBy.criterionId} (${d.confidence.limitedBy.factor})`,
    ...(d.quality
      ? [
          d.question.compare.by === "model"
            ? "Confidence measures how often resampling preserves each matchup winner or lack of one, capped by coverage."
            : "Confidence measures how often resampling gives the same answer about clearing the improvement bar, capped by coverage. A stable miss does not establish that the baseline is better.",
        ]
      : []),
    d.question.decision,
    d.question.body,
    "",
    ...(d.question.references
      ? [
          "Judge | Reviews | Classification | Alarm agreement | Severity agreement | MAE | Drift | USD/vote | ms/vote",
          "---|---|---|---|---|---|---|---|---",
          ...d.arms.map((a) => {
            const m = a.judgeMetrics;
            return [
              a.displayName,
              a.n,
              ...[
                m?.classification,
                m?.falseAlarmAgreement,
                m?.severityAgreement,
                m?.consensusMae,
                m?.repeatDrift,
                m?.costPerVote,
                m?.wallMsPerVote,
              ].map((n) => n?.toFixed(4) ?? "—"),
            ].join(" | ");
          }),
        ]
      : [
          "Arm | Trials | Cases | Reps | Score | Recall | Alarms/clean | Wall ms | Subject USD | Judge USD",
          "---|---|---|---|---|---|---|---|---|---",
          ...d.arms.map((a) =>
            [
              a.displayName,
              a.n,
              a.cases,
              a.reps,
              ...[a.score, a.defectRecall, a.falseAlarmsPerClean].map((n) =>
                n === null ? "not recorded" : n.toFixed(4),
              ),
              a.wallMsPerTrial?.toFixed(0) ?? "—",
              usd(a.costPerTrial, a.billing, a.partial),
              usd(a.judgeCostPerTrial, a.judgeBilling, a.judgePartial),
            ].join(" | "),
          ),
        ]),
    "",
    ...d.criteria.map((c, i) => {
      const state = d.quality?.groups[i].state ?? d.comparisons[i]?.decision.state ?? answer(c);
      return `- ${state} · ${c.confidence.value}/100: ${c.text} — ${c.detail}`;
    }),
    ...(d.optionalGrades?.count
      ? [
          "Optional: " +
            d.optionalGrades.text +
            " (" +
            usd(d.optionalGrades.estUsd, "unknown") +
            ")",
        ]
      : []),
    ...d.gaps.map((g) => `- Gap: ${g.text} (${usd(g.estUsd, g.billing)})`),
    ...d.versionNotes.map((n) => `- ${n}`),
    `Runs: ${d.runs.join(", ")}`,
  ].join("\n");
}
