import type { jobHistory } from "./jobs.ts";
import type { QuestionDetail } from "./questions.ts";
import type { RunSnapshot } from "./audit.ts";
import type { Case, GradeRecord, Id, Trial } from "./types.ts";
import { modelIdentity } from "./model-name.ts";
import { trialKey } from "./matrix.ts";
import { trialVotes } from "./votes.ts";
import { answerKeyVersion } from "./blind.ts";

type ReportJob = ReturnType<typeof jobHistory>["recent"][number];

// The same review can be ordinary work and a private calibration input.
// Decide by the record being projected, never by a list of private trial IDs.
type Evidence =
  | { kind: "job"; job: ReportJob }
  | { kind: "question"; role: string }
  | { kind: "run"; id: Id; ordinaryRuns: ReadonlyArray<Id> };
function visibility(source: Evidence) {
  switch (source.kind) {
    case "job":
      return source.job.kind === "reference" ? "aggregate" : "ordinary";
    case "run":
      return source.ordinaryRuns.includes(source.id) ? "ordinary" : "private";
    case "question":
      return source.role === "judge" ? "aggregate" : "ordinary";
  }
}

export function publicJob(job: ReportJob): ReportJob {
  if (visibility({ kind: "job", job }) === "ordinary") {
    return job;
  }
  return { ...job, planId: null, runIds: [], sessions: [] };
}

// Only the ordinary run library can supply either grade records or review text.
// A case, trial or family assignment is never an input to the public projection.
export function publicRun(
  id: Id,
  library: {
    listRuns(): ReadonlyArray<Id>;
    loadRun(id: Id): RunSnapshot;
    review?: (run: Id, trial: Trial) => string | null;
  },
) {
  if (visibility({ kind: "run", id, ordinaryRuns: library.listRuns() }) !== "ordinary") {
    return null;
  }
  const run = library.loadRun(id);
  return {
    run,
    review: (key: string) => reviewDetail(run, key, library.review),
    trials: (grades: ReadonlyArray<GradeRecord>, counted: ReadonlySet<string>) =>
      publicTrials(run, grades, counted),
  };
}

export function publicCase(task: Case) {
  const key = task.expect;
  return {
    kind: key?.kind ?? null,
    answerKeyVersion: answerKeyVersion(key),
    expect: key
      ? {
          kind: key.kind,
          provisional: key.kind === "clean" && !!key.provisional,
          defects:
            key.kind === "defects"
              ? key.defects.map(({ id, description }) => ({ id, description }))
              : [],
          acceptable: key.acceptable?.map(({ id, description }) => ({ id, description })) ?? [],
        }
      : null,
  };
}

// workspace() uses eval-workspace-<random>/<run>-<trial> as the checkout.
// The capture adapter may already have substituted [workspace] for that root.
const hostPath =
  /(?<![\w./\\])(?:file:\/\/|[a-z]:[\\/]|\\\\|~?\/|\[workspace\][\\/]|(?:[\w.-]+[\\/])*(?:subagent-reports|session-reports)[\\/])[^\s"'<>`]+/gi;
const checkout = /^(?:\[workspace\]|.*[\\/]eval-workspace-[\w-]+[\\/][^\\/]+)[\\/](.+)$/;
export function publicText(value: string, filter: (v: string) => string) {
  return filter(value).replaceAll(hostPath, (path) => {
    if (/(?:^|[\\/])(?:session-reports|subagent-reports|\.\.)(?:[\\/]|$)/i.test(path)) {
      return "[path]";
    }
    return checkout.exec(path)?.[1] ?? "[path]";
  });
}

function identity(run: RunSnapshot, t: Trial) {
  const variant = run.spec.variants.find((v) => v.id === t.variantId);
  return {
    key: trialKey(t),
    caseId: t.caseId,
    variantId: t.variantId,
    rep: t.rep,
    displayName: variant ? modelIdentity(variant.model).displayName : t.variantId,
  };
}

function reviewDetail(
  run: RunSnapshot,
  key: string,
  read?: (run: Id, trial: Trial) => string | null,
) {
  const t = run.trials.find((t) => trialKey(t) === key);
  if (!t || t.outcome.status !== "completed") {
    return null;
  }
  const text = read?.(run.runId, t);
  return text ? { ...identity(run, t), eval: run.spec.eval, text } : null;
}

function publicTrials(
  run: RunSnapshot,
  grades: ReadonlyArray<GradeRecord>,
  counted: ReadonlySet<string>,
) {
  const votes = trialVotes(grades);
  const checks = Map.groupBy(run.checks, (c) => c.trialKey);
  return run.trials.map((t) => {
    const key = trialKey(t);
    return {
      ...identity(run, t),
      status: t.outcome.status,
      checks: (checks.get(key) ?? []).map(({ id, status, output }) => ({ id, status, output })),
      grades: (votes.get(key) ?? []).map(({ grade, score }) => ({
        judge: modelIdentity(grade.judge.model),
        draw: grade.draw,
        score: score.score,
        reason: score.reason,
        counted: counted.has(score.voteId),
        defects: score.defects?.map(({ id, found }) => ({ id, found })) ?? null,
        falseAlarms: score.falseAlarms?.map(({ severity, text }) => ({ severity, text })) ?? null,
        missingReason: "missingReason" in score ? score.missingReason : undefined,
      })),
    };
  });
}
// Trial links would reveal the membership of private calibration sets.
function publicComparisons(d: QuestionDetail, calibration: boolean) {
  if (!calibration) {
    return d.comparisons;
  }
  type Arm = QuestionDetail["comparisons"][number]["base"];
  const aggregate = (s: Arm["observed"]) => ({ ...s, evidence: [], runIds: [] });
  const arm = (a: Arm) => ({ ...a, observed: aggregate(a.observed), paired: aggregate(a.paired) });
  return d.comparisons.map(({ decision, base, candidate, paired }) => ({
    decision,
    base: arm(base),
    candidate: arm(candidate),
    paired: { ...paired, base: aggregate(paired.base), candidate: aggregate(paired.candidate) },
  }));
}

export function publicQuestion(d: QuestionDetail & { ruleHistory?: Array<unknown> }) {
  const { id, title, decision, selector, compare } = d.question;
  const calibration = visibility({ kind: "question", role: d.role }) === "aggregate";
  return {
    question: {
      id,
      title,
      decision,
      selector: { eval: selector.eval, panel: selector.panel },
      compare: { by: compare.by },
    },
    ruleHistory: d.ruleHistory ?? [],
    role: d.role,
    referenceStatus: d.referenceStatus,
    status: d.status,
    state: d.state,
    verdict: d.verdict,
    leaning: d.leaning,
    headline: d.headline,
    missing: d.missing,
    confidence: d.confidence,
    targets: d.targets,
    criteria: d.criteria,
    arms: d.arms,
    quality: d.quality,
    gaps: d.gaps,
    gapCounts: d.gapCounts,
    pairedGrades: d.pairedGrades,
    comparisons: publicComparisons(d, calibration),
    evidence: calibration ? [] : d.evidence,
    runs: calibration ? [] : d.runs,
    byJudge: calibration ? undefined : d.byJudge,
  };
}
