import { judgePrices, reviewerPrices } from "./effort-pricing.ts";
import { effortData, evidence } from "./profiles.ts";
import { calibrate, judgeDecision, judgeMetrics } from "./calibration.ts";
import type { Calibration } from "./calibration.ts";
import { pairedReviews, reviewDecision } from "./effort.ts";
import { exhaustedProviders, providerOf } from "./quota.ts";
import { byJudge, judgeSet, judgeKey, trialVotes, findingsByJudge } from "./votes.ts";
import type { Vote } from "./votes.ts";
import { family } from "./audit.ts";
import { answerKeyVersion, promptVersion } from "./blind.ts";
import { recallSaturated } from "./saturation.ts";
import { confidence, compared } from "./confidence.ts";
import { modelName, modelIdentity } from "./model-name.ts";
import { trialKey } from "./matrix.ts";
import { subjectCosts, judgeCosts } from "./costs.ts";
import type { RunSnapshot } from "./audit.ts";
import type { Question } from "./question-schema.ts";
import type { Case, Variant, Id, Panel, Score, Trial } from "./types.ts";

export type Catalog = { cases: Array<Case>; variants: Array<Variant>; panels: Array<Panel> };
export type Row = {
  calibration?: Calibration;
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
function axis(v: Variant, key: string) {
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
  const match = cases.find((c) => c.id === task.id && c.prompt === task.prompt);
  return match
    ? {
        ...task,
        expect: match.expect,
      }
    : task;
}
export function eligibleJudge(q: Question, subject: string, judge: string) {
  return q.judgePolicy === "all" || family(subject) !== family(judge);
}
export function select(q: Question, runs: ReadonlyArray<RunSnapshot>, catalog: Catalog) {
  const rows: Array<Row> = [];
  const judges = judgeSet(catalog.panels, [q.selector.panel].flat());
  for (const run of runs) {
    if (run.spec.suite !== q.selector.suite) {
      continue;
    }
    const votes = trialVotes(run.grades.filter((g) => judges.has(judgeKey(g.judge))));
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
      const version = answerKeyVersion(enriched.expect);
      const current = (votes.get(trialKey(trial)) ?? []).filter((v) => {
        const grade = v.grade;
        return (
          grade.answerKeyVersion === version && grade.promptVersion === promptVersion(task.rubric)
        );
      });
      rows.push({
        run: run.runId,
        trial,
        task: enriched,
        model: variant.model,
        key: axis(variant, q.compare.by),
        billed: q.judgePolicy === "cross-family" ? current : undefined,
        votes: current.filter((vote) => eligibleJudge(q, variant.model, vote.grade.judge.model)),
      });
    }
  }
  return rows;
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
function alarms(rows: Array<Row>, important = false) {
  return mean(
    rows.flatMap((r) =>
      r.task.expect?.kind === "clean"
        ? findingsByJudge(r.votes, (score) =>
            recorded(r, score) && score.falseAlarms
              ? [score.falseAlarms.filter((a) => !important || a.severity === "important").length]
              : [],
          )
        : [],
    ),
  );
}
function summarize(key: Id, rows: Array<Row>) {
  const counts = [...Map.groupBy(rows, (r) => r.task.id).values()].map((items) => items.length);
  const costs = subjectCosts(rows.map((r) => r.trial));
  const judgeTotals = judgeCosts([
    ...new Set(rows.flatMap((r) => (r.billed ?? r.votes).map((v) => v.grade))),
  ]);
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
    n: rows.length,
    wallMsPerTrial: mean(rows.map((r) => r.trial.outcome.wallMs)),
    importantFalseAlarmsPerClean: alarms(rows, true),
    eligibleVotes: rows.reduce((sum, r) => sum + byJudge(r.votes).length, 0),
    cases: counts.length,
    reps: counts.length ? Math.min(...counts) : 0,
    score: mean(rows.flatMap((r) => byJudge(r.votes).map((v) => v.score))),
    defectRecall: mean(
      rows.flatMap((r) =>
        findingsByJudge(r.votes, (score) =>
          recorded(r, score) ? (score.defects?.map((d) => Number(d.found)) ?? []) : [],
        ),
      ),
    ),
    falseAlarmsPerClean: alarms(rows),
    billing: costs.cost.billing,
    judgeBilling: judgeTotals.cost.billing,
    partial: costs.cost.partial,
    judgePartial: judgeTotals.cost.partial || judge.includes(null),
    costPerTrial: costs.costPerTrial,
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
    case "wall_ms_per_trial":
      return a.wallMsPerTrial;
    case "cost_per_trial":
      return a.costPerTrial;
    case "judge_cost_per_trial":
      return a.judgeCostPerTrial;
    case "total_cost":
      return a.costPerTrial === null || a.judgeCostPerTrial === null
        ? null
        : a.costPerTrial + a.judgeCostPerTrial;
    default:
      return null;
  }
}
function check(c: Criterion, groups: Map<Id, Array<Row>>) {
  function result(pass: boolean | null, detail: string, winner?: Id) {
    const outcome: Result = pass === null ? "insufficient" : pass ? "met" : "not_met";
    return { id: c.id, text: c.text, result: outcome, detail, winner };
  }
  const missing = result(null, "Not recorded for all required arms.");
  if (c.kind === "judge_effort") {
    const d = judgeDecision(c, groups);
    return d ? result(d.pass, d.detail) : missing;
  }
  if (c.kind === "rank") {
    const arms = [...groups].map(([k, rows]) => ({
      ...summarize(k, rows),
      cost: measure(rows, "total_cost"),
    }));
    if (
      arms.length < 2 ||
      arms.some((a) => [a.defectRecall, a.falseAlarmsPerClean, a.score, a.cost].includes(null))
    ) {
      return missing;
    }
    arms.sort(
      (a, b) =>
        Number(b.defectRecall) - Number(a.defectRecall) ||
        Number(a.falseAlarmsPerClean) - Number(b.falseAlarmsPerClean) ||
        Number(b.score) - Number(a.score),
    );
    const top = arms[0];
    const tied = arms
      .filter(
        (a) =>
          a.defectRecall === top.defectRecall &&
          a.falseAlarmsPerClean === top.falseAlarmsPerClean &&
          Number(top.score) - Number(a.score) <= c.tiePoints,
      )
      .sort((a, b) => Number(a.cost) - Number(b.cost));
    if (tied.length > 1 && tied[0].cost === tied[1].cost) {
      return result(false, "No unique winner.");
    }
    return result(
      true,
      `Winner: ${tied[0].key} (${tied.length > 1 ? "cost tie-break" : "quality"}).`,
      tied[0].key,
    );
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
  if (c.kind === "reviewer_effort") {
    const decision = reviewDecision(c, groups);
    return decision ? result(decision.pass, decision.detail) : missing;
  }
  if (c.kind === "retain") {
    const catches = (rows: Array<Row>) =>
      rows.flatMap((r) =>
        r.votes.flatMap(({ score }) =>
          recorded(r, score)
            ? (score.defects?.map((d) => ({
                key: `${modelName(r.model)} ${r.task.id}/${d.id}`,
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
        detail: `${model ? modelName(model) : c.arm}: ${a.toFixed(3)} vs ${b.toFixed(3)}`,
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

function sufficient(q: Question, rule: Criterion, groups: Map<Id, Array<Row>>, keys: Set<Id>) {
  const required = compared(rule, keys);
  if (rule.kind === "rank" && required.length < 2) {
    return false;
  }
  const byArm = required.map((key) => groups.get(key) ?? []);
  const byModel = rule.kind === "compare" && rule.scope === "any_model";
  const models = byModel ? [...new Set(byArm.flat().map((r) => r.model))] : [undefined];
  return (
    models.length > 0 &&
    models.every((model) => {
      const counts = byArm.map((rows) =>
        Map.groupBy(
          rows.filter((r) => !model || model === r.model),
          (r) => r.task.id,
        ),
      );
      return (
        [...counts[0].keys()].filter((k) =>
          counts.every((group) => (group.get(k)?.length ?? 0) >= q.settle.minReps),
        ).length >= q.settle.minCases
      );
    })
  );
}
function reviewerCoverage(
  rule: Extract<Criterion, { kind: "reviewer_effort" }>,
  ready: Array<Row>,
  catalog: Catalog,
  { minCases, minReps }: Question["settle"],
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
  const counts = [...Map.groupBy(existing, (r) => r.task.id).values()]
    .map((items) => ({
      task: items[0].task,
      arms: [high, medium].map((v) =>
        Math.min(minReps, items.filter((r) => r.key === v.id).length),
      ),
    }))
    .sort(({ arms: [a, b] }, { arms: [c, d] }) => c + d - a - b)
    .slice(0, minCases);
  const missing = [high, medium].flatMap((v, i) => {
    const known = counts.flatMap(({ task, arms }) =>
      arms[i] < minReps ? [{ v, task, n: minReps - arms[i] }] : [],
    );
    const unspecified = (minCases - counts.length) * minReps;
    return unspecified ? [...known, { v, task: undefined, n: unspecified }] : known;
  });
  const need = missing.reduce((sum, x) => sum + x.n, 0);

  // Each repetition submits the missing arms of a case together.
  const singles = counts.reduce((sum, { arms: [a, b] }) => sum + Math.abs(a - b), 0);
  return {
    rule,
    missing,
    need,
    singles,
    pairs: (need - singles) / 2,
    paired: pairedReviews(existing, rule),
  };
}
export function evaluateQuestion(
  question: Question,
  snapshots: ReadonlyArray<RunSnapshot>,
  catalog: Catalog,
) {
  const q = question,
    reviews = select(q, snapshots, catalog);
  const slots = [...judgeSet(catalog.panels, [q.selector.panel].flat()).values()];
  const history = snapshots.filter((r) => r.spec.suite === q.selector.suite);
  const calibration = q.references ? calibrate(q, reviews, slots, history) : undefined;
  const rows: Array<Row> = calibration?.rows ?? reviews;
  const effort = q.settle.criteria.filter((c) => c.kind === "reviewer_effort");
  const blocked = exhaustedProviders(snapshots);
  const roster = slots.filter((j) => !blocked.has(providerOf(j.model)));
  const ready = effort.length
    ? rows.filter((r) =>
        roster.every(
          (j) =>
            !eligibleJudge(q, r.model, j.model) ||
            r.votes.some((v) => judgeKey(v.grade.judge) === judgeKey(j)),
        ),
      )
    : rows;
  const coverage = effort.map((rule) => reviewerCoverage(rule, ready, catalog, q.settle));
  const paired: Array<Row> =
    calibration?.paired ?? (effort.length ? coverage.flatMap((c) => c.paired) : rows);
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
      : q.judgePolicy === "all"
        ? observedGroups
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
      const models = [...new Set(items.map((r) => r.model))].map((model) => ({
        model,
        displayName: modelName(model),
      }));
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
      return {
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
    if (rule.kind === "rank") {
      required.add("score");
      required.add("false_alarms");
      required.add("defect_recall");
      required.add("total_cost");
    }
  }
  const needsBugs = required.has("defect_recall"),
    needsClean = required.has("false_alarms") || required.has("important_false_alarms");
  const needsVotes =
    needsBugs ||
    needsClean ||
    required.has("score") ||
    required.has("judge_cost_per_trial") ||
    required.has("total_cost");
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
  const gaps: Array<{ text: string; estUsd: number | null; billing: string }> = [];
  function gap(text: string, count = 0, rate = price, mode = billing) {
    gaps.push({
      text,
      billing: count ? mode : "unknown",
      estUsd: !count ? 0 : rate === null ? null : count * rate,
    });
  }
  if (calibration) {
    gaps.push(...calibration.gaps);
  } else if (effort.length) {
    const review = reviewerPrices(history),
      grade = judgePrices(history);
    for (const { rule, missing, need, singles, pairs } of coverage) {
      if (need) {
        const estimates = [
          ...missing.map(({ v, n, task }) => {
            const rate = review(v, task);
            return rate && rate.usd * n;
          }),
          ...roster.flatMap((j) =>
            [singles, pairs].flatMap((requests, i) => {
              if (!requests) {
                return [];
              }
              const price = grade(j.model, i + 1);
              return [price && price.usd * requests];
            }),
          ),
        ];
        gap(
          `${rule.id}: need ${need} more reviews to complete pairs across ${minCases} cases.`,
          1,
          estimates.some((n) => n === undefined)
            ? null
            : estimates.reduce<number>((sum, n) => sum + (n ?? 0), 0),
        );
      }
    }
  } else {
    const minArms = rules.some((r) => r.kind === "rank") ? 2 : 1;
    const totalArms = Math.max(keys.size, minArms);
    const missingCases = Math.max(0, minCases - cases.size);
    if (missingCases) {
      gap(`Add ${missingCases} cases to reach ${minCases}.`, missingCases * totalArms * minReps);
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
      if (!items.length) {
        gap(`Missing arm: ${key}.`, missing);
      } else if (missing) {
        gap(
          `${key}: add ${missing} ${missing === 1 ? "trial" : "trials"} to reach ${minReps} per case.`,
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
        `Missing ${missingVotes} trusted ${needsBugs || needsClean ? "defect/false-alarm " : ""}votes.`,
        missingVotes,
        vote,
        judgeCost.billing,
      );
    }
  }
  const partialSubject = !calibration && !effort.length && subjectCost.partial;
  const partialJudge = arms.some((a) => a.judgePartial);
  if ((required.has("cost_per_trial") || required.has("total_cost")) && partialSubject) {
    gap("Subject pricing is partial.");
  }
  if (
    (required.has("judge_cost_per_trial") || required.has("total_cost")) &&
    partialJudge &&
    rows.some((r) => (r.billed ?? r.votes).some((v) => judgeCosts([v.grade]).cost.partial))
  ) {
    gap("Judge pricing is partial.");
  }
  const { criteria: ratings, overall } = confidence(q, paired, keys, (rule, sample) => {
    const { result, winner } = check(rule, sample);
    return result === "insufficient" ? null : (winner ?? result);
  });
  const criteria = rules.map((rule, i) => {
    const { id, text, result, detail: raw, winner } = check(rule, groups);
    const named =
      winner && q.compare.by === "model" ? arms.find((a) => a.key === winner) : undefined;
    const detail = named ? raw.replace(named.key, () => named.displayName) : raw;
    const item = { id, text, result, detail, confidence: ratings[i] };
    if (!sufficient(q, rule, groups, keys)) {
      if (!gaps.length) {
        gap(`Need ${minCases} matched cases × ${minReps} reps for ${rule.id}.`);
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
    const costMeasure =
      rule.kind === "rank" ? "total_cost" : "measure" in rule ? rule.measure : undefined;
    if (
      (partialSubject && (costMeasure === "total_cost" || costMeasure === "cost_per_trial")) ||
      (partialJudge && (costMeasure === "total_cost" || costMeasure === "judge_cost_per_trial"))
    ) {
      return {
        ...item,
        result: "insufficient" as const,
        detail: "Incomplete pricing. " + item.detail,
      };
    }
    if (item.result === "insufficient" && !gaps.length) {
      gap(`Missing matched evidence: ${rule.id}.`);
    }
    return item;
  });
  if (effort.length && !gaps.length && criteria.some((c) => c.result === "insufficient")) {
    gap("Need priced, structured pairs on defect and clean cases.");
  }
  const status = q.conclusion
    ? "answered"
    : gaps.length
      ? "insufficient"
      : criteria.every((c) => c.result === "met")
        ? "met"
        : criteria.every((c) => c.result === "not_met")
          ? "not_met"
          : "mixed";
  const directions = new Set(criteria.flatMap((c) => ("leaning" in c ? [c.leaning] : [])));
  const leaning =
    directions.size > 1 ? ("mixed" as const) : (directions.values().next().value ?? null);
  const headline = q.conclusion ?? gaps[0]?.text ?? criteria.map((c) => c.detail).join("; ");
  return {
    ...effortData(
      q,
      catalog,
      slots,
      rows,
      groups,
      criteria,
      arms,
      new Map(coverage.map((c) => [c.rule.id, c.need])),
    ),
    evidence: evidence(rows),
    leaning,
    referencedReviews: calibration
      ? new Set(rows.map((r) => r.run + "/" + trialKey(r.trial))).size
      : undefined,
    judges: slots.map((j) => ({ id: j.id, ...modelIdentity(j.model) })),
    judgePolicy: q.judgePolicy,
    confidence: overall,
    question,
    headline,
    arms,
    criteria,
    status,
    gaps,
    runs,
    conclusion: q.conclusion,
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
    confidence: { value: d.confidence.value, limitedBy: d.confidence.limitedBy },
    models: [
      ...new Map(d.arms.flatMap((a) => a.models.map((m) => [m.model, m] as const))).values(),
    ],
    judges: d.judges,
    role: d.role,
    referenceSetId: d.referenceSetId,
    referenceStatus: d.referenceStatus,
    decisions: d.decisions,
    groups: d.groups,
    leaning: d.leaning,
    status: d.status,
    headline: d.headline,
    gaps: { count: d.gaps.length, estUsd, billing: gapBilling(d.gaps) },
    evidence,
  };
}
function usd(n: number | null, mode: string, partial = false) {
  if (n === null) {
    return "not recorded";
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
          s.status,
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
    `# ${d.question.title} — ${d.status}`,
    `Confidence: ${d.confidence.value}/100 · ${d.confidence.limitedBy.criterionId} (${d.confidence.limitedBy.factor})`,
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
    ...d.criteria.map(
      (c) =>
        `- ${c.result}${"leaning" in c ? ` (${c.leaning})` : ""} · ${c.confidence.value}/100: ${c.text} — ${c.detail}`,
    ),
    ...d.gaps.map((g) => `- Gap: ${g.text} (${usd(g.estUsd, g.billing)})`),
    `Runs: ${d.runs.join(", ")}`,
    `Conclusion: ${d.conclusion ?? "pending"}`,
  ].join("\n");
}
