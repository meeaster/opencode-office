import { answerKeyVersion } from "./blind.ts";
import { judgeMetrics } from "./calibration.ts";
import { judgeCosts, subjectCosts } from "./costs.ts";
import { reviewStats, caughtDefects, extraDefects } from "./effort.ts";
import { trialKey } from "./matrix.ts";
import { modelIdentity } from "./model-name.ts";
import type { Question } from "./question-schema.ts";
import type { Row, QuestionDetail, Catalog } from "./questions.ts";
import type { Id, Judge } from "./types.ts";
import { byJudge } from "./votes.ts";

type Rating = {
  detail?: string;
  id: Id;
  result: string;
  leaning?: string;
  confidence: { value: number; coverage: number; stability: number };
};
function hash(x: unknown) {
  return new Bun.CryptoHasher("sha256").update(JSON.stringify(x)).digest("hex");
}
function mean(ns: Array<number>) {
  return ns.length ? ns.reduce((a, b) => a + b, 0) / ns.length : null;
}
function delta(a: number | null, b: number | null) {
  return a === null || b === null ? null : a - b;
}
function ratio(a: number | null, b: number | null) {
  return a === null || !b ? null : a / b;
}
export function evidence(rows: Array<Row>) {
  return rows.map((r) => {
    const trial = trialKey(r.trial),
      version = answerKeyVersion(r.task.expect);
    const trialId = hash([r.run, trial, version]);
    return {
      trialId,
      runId: r.run,
      caseId: r.task.id,
      trial,
      version,
      model: r.model,
      armKey: r.key,
      voteIds: r.votes.map((v) => v.score.voteId),
    };
  });
}
type ObservedArm = {
  key: Id;
  score: number | null;
  importantFalseAlarmsPerClean: number | null;
  falseAlarmsPerClean: number | null;
  costPerTrial: number | null;
};
function side(rows: Array<Row>, judge: boolean, observed?: ObservedArm) {
  const measures = judge ? judgeMetrics(rows) : null;
  const stats = judge || observed ? null : reviewStats(rows);
  const found = judge ? null : (stats?.found ?? caughtDefects(rows));
  const tasks = new Map(rows.map((r) => [r.task.id, r.task.expect]));
  const counts = [...Map.groupBy(rows, (r) => r.task.id).values()];
  const costs = judge
    ? judgeCosts([...new Set(rows.flatMap((r) => r.votes.map((v) => v.grade)))]).cost
    : subjectCosts(rows.map((r) => r.trial)).cost;
  const score = observed
    ? observed.score
    : judge
      ? mean(rows.map((r) => byJudge(r.votes)[0].score))
      : (stats?.score ?? null);
  const cost = judge
    ? (measures?.costPerVote ?? null)
    : observed
      ? observed.costPerTrial
      : (stats?.cost ?? null);
  const scoredReviews = rows.filter((r) => r.votes.length).length;
  const empty = judge ? "no votes" : "no reviews";
  const wallMs = judge
    ? (measures?.wallMsPerVote ?? null)
    : mean(rows.map((r) => r.trial.outcome.wallMs));
  return {
    scoredReviews,
    scoreReason: !rows.length
      ? empty
      : !scoredReviews
        ? "no eligible current-key votes"
        : scoredReviews < rows.length
          ? `${rows.length - scoredReviews} reviews without eligible current-key votes`
          : null,
    costReason: !rows.length
      ? empty
      : costs.reasons.join("; ") || (cost === null ? "usage not recorded" : null),
    n: rows.length,
    cases: tasks.size,
    caseCounts: {
      clean: [...tasks.values()].filter((t) => t?.kind === "clean").length,
      defects: [...tasks.values()].filter((t) => t?.kind === "defects").length,
    },
    reps: counts.length ? Math.min(...counts.map((g) => g.length)) : 0,
    cleanReviews: rows.filter((r) => r.task.expect?.kind === "clean").length,
    score,
    bugsCaught: found?.size ? [...found.values()].reduce((n, set) => n + set.size, 0) : null,
    knownBugs: !found?.size
      ? null
      : [...found.keys()].reduce((n, k) => {
          const t = tasks.get(k);
          return n + (t?.kind === "defects" ? t.defects.length : 0);
        }, 0),
    importantFalseAlarmsPerClean: judge
      ? null
      : observed
        ? observed.importantFalseAlarmsPerClean
        : (stats?.alarms ?? null),
    falseAlarmsPerClean: judge
      ? null
      : observed
        ? observed.falseAlarmsPerClean
        : mean(
            rows.flatMap((r) =>
              r.task.expect?.kind === "clean"
                ? byJudge(r.votes).flatMap((j) =>
                    j.group.flatMap((v) =>
                      v.score.falseAlarms ? [v.score.falseAlarms.length] : [],
                    ),
                  )
                : [],
            ),
          ),
    cost,
    billing: costs.billing,
    partial: costs.partial,
    wallMs,
    wallMsReason: wallMs === null ? (rows.length ? "duration not recorded" : empty) : null,
    judgeMetrics: measures,
    runIds: [...new Set(rows.map((r) => r.run))],
    evidence: evidence(rows),
  };
}
export function effortData(
  q: Question,
  catalog: Catalog,
  slots: Array<Judge>,
  rows: Array<Row>,
  pairs: Map<Id, Array<Row>>,
  ratings: Array<Rating>,
  arms: Array<ObservedArm>,
  missingReviews: ReadonlyMap<Id, number>,
) {
  const judge = !!q.references,
    role = judge ? "judge" : "reviewer";
  const referenceSetId = q.references
    ? hash(q.references.map((r) => JSON.stringify(r)).sort())
    : null;
  const referenceStatus = q.referenceStatus ?? null;
  const evidenceSetId = hash([
    q.id,
    q.quality,
    q.selector,
    q.judgePolicy,
    slots.map((j) => [j.model, j.agent]),
    referenceSetId,
  ]);
  const comparisons = q.settle.criteria.flatMap((rule, i) => {
    if (rule.kind !== "reviewer_effort" && rule.kind !== "judge_effort") {
      return [];
    }
    const rating = ratings[i];
    function arm(key: Id) {
      const variant = catalog.variants.find((v) => v.id === key);
      const model = judge ? slots.find((j) => j.id === key)?.model : variant?.model;
      const observed = arms.find((a) => a.key === key);
      if (!model || !observed) {
        throw Error("Missing effort arm " + key);
      }
      const [modelId, effort] = model.split("#");
      const identity = {
        ...modelIdentity(model),
        role,
        armKey: key,
        skill: judge ? null : (variant?.axes?.skill ?? null),
        modelId,
        effort,
      };
      return {
        ...identity,
        observed: side(
          rows.filter((r) => r.key === key),
          judge,
          observed,
        ),
        paired: side(pairs.get(key) ?? [], judge),
      };
    }
    const base = arm(rule.against),
      candidate = arm(rule.arm);
    const a = candidate.paired,
      b = base.paired;
    const changedCases = judge
      ? []
      : extraDefects(
          caughtDefects(pairs.get(rule.arm) ?? []),
          caughtDefects(pairs.get(rule.against) ?? []),
        );
    const reason = {
      extraDefectCases: !judge && a.caseCounts.defects ? changedCases.length : null,
      scoreDelta: delta(a.score, b.score),
      costRatio: ratio(a.cost, b.cost),
      timeDelta: delta(a.wallMs, b.wallMs),
      alarmDelta: delta(a.importantFalseAlarmsPerClean, b.importantFalseAlarmsPerClean),
      maeDelta: delta(a.judgeMetrics?.consensusMae ?? null, b.judgeMetrics?.consensusMae ?? null),
      driftRatio: ratio(a.judgeMetrics?.repeatDrift ?? null, b.judgeMetrics?.repeatDrift ?? null),
      classificationDelta: delta(
        a.judgeMetrics?.classification ?? null,
        b.judgeMetrics?.classification ?? null,
      ),
    };
    const direction =
      rating.result === "met" || rating.leaning === "toward_met"
        ? "switch"
        : rating.result === "not_met" || rating.leaning === "toward_not_met"
          ? "keep"
          : "pending";
    const provisional = referenceStatus === "draft" || rating.result === "insufficient";
    const chosen =
      direction === "pending" ? null : direction === "switch" ? candidate.effort : base.effort;
    const missing = judge
      ? (q.references?.length ?? 0) * 2 - base.observed.n - candidate.observed.n
      : missingReviews.get(rule.id);
    if (missing === undefined) {
      throw Error("Missing reviewer coverage");
    }
    const blockers = [
      ...(judge
        ? missing
          ? ["coverage"]
          : []
        : rating.confidence.coverage < 100
          ? ["preference coverage"]
          : []),
      ...(referenceStatus === "draft" ? ["draft"] : []),
      ...(judge && (a.partial || b.partial) ? ["pricing"] : []),
      ...(judge && !missing && direction === "pending" && reason.driftRatio === null
        ? ["repeats"]
        : []),
    ];
    const reasonCode =
      rule.kind === "judge_effort" && reason.costRatio !== null && reason.costRatio > rule.costRatio
        ? "cost"
        : direction === "pending"
          ? (blockers.find((v) => v !== "draft") ?? "evidence")
          : rule.kind === "reviewer_effort"
            ? "preference"
            : (reason.classificationDelta ?? 0) > 0
              ? "classification"
              : (reason.maeDelta ?? 0) <= -rule.maeGain
                ? "mae"
                : "drift";
    const decision = {
      criterionId: rule.id,
      group: base.displayName.split(" · ")[0],
      modelId: base.modelId,
      baseEffort: base.effort,
      candidateEffort: candidate.effort,
      verdict: direction,
      chosen,
      provisional,
      confidence: rating.confidence.value,
      coverage: rating.confidence.coverage,
      stability: rating.confidence.stability,
      reasonCode,
      reason,
    };
    return [
      {
        decision,
        base,
        candidate,
        paired: {
          criterionId: rule.id,
          base: b,
          candidate: a,
          caseCounts: a.caseCounts,
          reps: a.reps,
          ...reason,
          changedCases,
          missing,
          blockers,
        },
      },
    ];
  });
  const decisions = comparisons.map((c) => c.decision);
  const groups = decisions.map((d) => ({
    name: d.group,
    base: d.baseEffort,
    candidate: d.candidateEffort,
    verdict: d.chosen ?? "pending",
    draft: d.provisional,
    confidence: d.confidence,
    reason: judge
      ? d.reason.costRatio === null
        ? "—"
        : `${d.reason.costRatio.toFixed(2)}×`
      : (ratings.find((r) => r.id === d.criterionId)?.detail ?? "Pending"),
  }));
  return {
    role,
    referenceSetId,
    referenceStatus,
    evidenceSetId,
    decisions,
    groups,
    comparisons,
    paired: comparisons.map((c) => c.paired),
  };
}

export function modelGrid(details: Array<QuestionDetail>, role?: string, suite?: string) {
  const scoped = details.filter(
    (d) => (!role || d.role === role) && (!suite || d.question.selector.suite === suite),
  );
  const rows = scoped.flatMap((d) =>
    d.comparisons.map(({ decision, base, candidate, paired }) => {
      const cells = [base, candidate].map(({ observed, paired: matched, ...identity }) => {
        const arm = d.arms.find((a) => a.key === identity.armKey);
        if (!arm) {
          throw Error("Missing profile arm");
        }
        const links = new Set(observed.evidence.map((e) => e.trialId));
        const evidence = scoped.flatMap((other) => {
          const matches = other.evidence.filter(
            (e) => e.model === identity.model && links.has(e.trialId),
          );
          if (other !== d && !matches.length) {
            return [];
          }
          return [
            {
              id: other.question.id,
              title: other.question.title,
              summary: other.headline,
              confidence: other === d ? decision.confidence : other.confidence.value,
              runs: [...new Set(matches.map((e) => e.runId))],
              evidenceSetId: other.evidenceSetId,
              trialIds: matches.map((m) => m.trialId),
              voteIds: matches.flatMap((m) => m.voteIds),
            },
          ];
        });
        return {
          ...identity,
          ...observed,
          id: identity.model,
          name: decision.group,
          scope: [d.question.selector.suite, identity.skill ?? d.question.id].join(" · "),
          suite: d.question.selector.suite,
          evidenceSetId: d.evidenceSetId,
          questionIds: evidence.map((e) => e.id),
          criterionId: decision.criterionId,
          confidence: decision.confidence,
          chosen: decision.chosen === identity.effort,
          selected: !decision.provisional && decision.chosen === identity.effort,
          provisional: decision.provisional,
          arm,
          matched,
          evidence,
        };
      });
      return {
        questionId: d.question.id,
        role: d.role,
        suite: d.question.selector.suite,
        skill: base.skill,
        evidenceSetId: d.evidenceSetId,
        referenceSetId: d.referenceSetId,
        referenceStatus: d.referenceStatus,
        ...decision,
        cells,
        paired,
      };
    }),
  );
  return { rows, models: rows.flatMap((r) => r.cells) };
}
