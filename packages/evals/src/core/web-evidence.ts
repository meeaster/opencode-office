import type { BuildResults } from "./build-results.ts";
import type { Diagnostic } from "./diagnostic.ts";
import type { JobSession, jobHistory } from "./jobs.ts";
import type { QuestionDetail } from "./questions.ts";
import type { RunSnapshot } from "./audit.ts";
import type { Case, GradeRecord, Id, Trial } from "./types.ts";
import { reviewerNames, versionNames, versionOf } from "./versions.ts";
import { trialKey } from "./matrix.ts";
import { trialVotes } from "./votes.ts";
import { explainQuality } from "./quality.ts";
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

function timedSession(s: JobSession) {
  const end = s.endedAt ?? (s.status === "running" ? s.observedAt : null);
  return {
    ...s,
    wallMs: s.startedAt !== null && end !== null && end >= s.startedAt ? end - s.startedAt : null,
  };
}
export function publicSession(job: ReportJob, id: string) {
  if (visibility({ kind: "job", job }) !== "ordinary") {
    return null;
  }
  const session = job.sessions.find((s) => s.sessionId === id);
  return session
    ? {
        ...timedSession(session),
        children: job.sessions.filter((s) => s.parentId === id).map(timedSession),
      }
    : null;
}

export function publicJob(job: ReportJob) {
  const sessions = job.sessions.map(timedSession).map(({ tools, ...summary }) => summary);
  if (visibility({ kind: "job", job }) === "ordinary") {
    return { ...job, sessions };
  }
  return {
    ...job,
    planId: null,
    runIds: [],
    sessions: sessions.map(({ sessionId, rootId, parentId, serverId, children, ...row }) => ({
      ...row,
      case: "reference",
    })),
  };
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

// A slash may be a URL, API route, unit, shell example or repository citation.
// Match actual host prefixes even inside flags such as -I and -C.
export function publicText(
  filter: (value: string) => string,
  host?: { office: string; home: string; user: string; temp: string },
) {
  const roots = new Map<string, string>();
  if (host) {
    roots.set(host.home, "~");
    roots.set("~" + host.user, "~");
    roots.set(host.office, "[office]");
    roots.set(host.temp, "[temp]");
  }
  const prefix = host
    ? new RegExp(
        "(?:" +
          [...roots.keys()]
            .sort((a, b) => b.length - a.length)
            .map((path) => RegExp.escape(path))
            .join("|") +
          ")" +
          String.raw`(?=/|$|[^\w.-]|\.(?![\w.-]))`,
        "g",
      )
    : null;
  const checkout = host
    ? new RegExp(
        RegExp.escape(host.temp) + String.raw`/eval-(?:workspace-[\w-]+/[^/\s]+|home-[\w-]+)/`,
        "g",
      )
    : null;
  return (text: string) => {
    let value = filter(text).replaceAll(
      /(?:file:\/\/|(?<![\w])(?:[a-z]:[\\/](?!\/)|\\\\)|(?:[\w.-]+[\\/])*(?:subagent-reports|session-reports)[\\/])[^\s"'<>`]*[^\s"'<>`),.;:\]]/gi,
      "[path]",
    );
    if (checkout) {
      value = value.replaceAll(checkout, "");
    }
    if (prefix) {
      value = value.replaceAll(prefix, (match) => roots.get(match) ?? match);
    }
    return value.replaceAll("[workspace]/", "");
  };
}

function identity(run: RunSnapshot, t: Trial) {
  const variant = run.spec.variants.find((v) => v.id === t.variantId);
  return {
    key: trialKey(t),
    caseId: t.caseId,
    variantId: t.variantId,
    rep: t.rep,
    displayName: variant
      ? reviewerNames([{ spec: run.spec, trials: [t] }]).name(variant.model)
      : t.variantId,
    version: versionOf(t),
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
        judge: versionNames([{ model: grade.judge.model, version: versionOf(grade) }]).identity(
          grade.judge.model,
        ),
        version: versionOf(grade),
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

export function publicQuestion(
  d: QuestionDetail & {
    ruleHistory?: Array<unknown>;
    diagnostic?: Diagnostic;
    builds?: BuildResults;
  },
) {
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
    builds: d.builds,
    diagnostic: calibration ? undefined : d.diagnostic,
    assessments: calibration ? undefined : d.assessments,
    explanation:
      calibration || !d.quality ? undefined : explainQuality(d.question, d.quality.groups),
    gaps: d.gaps,
    olderVersions: d.olderVersions,
    versionNotes: d.versionNotes,
    gapCounts: d.gapCounts,
    pairedGrades: d.pairedGrades,
    comparisons: publicComparisons(d, calibration),
    evidence: calibration ? [] : d.evidence,
    runs: calibration ? [] : d.runs,
    byJudge: calibration ? undefined : d.byJudge,
  };
}

// A question's own selection and vote policy apply even when the viewer
// switches the panel on a run. Never infer membership from a plan or eval ID.
export function runQuestions(runId: Id, details: ReadonlyArray<QuestionDetail>) {
  return details.flatMap((d) => {
    if (visibility({ kind: "question", role: d.role }) !== "ordinary") {
      return [];
    }
    const rows = d.evidence.filter((e) => e.runId === runId);
    if (!rows.length) {
      return [];
    }
    const pairs =
      d.quality?.groups.flatMap((g) =>
        g.pairs.filter((p) => p.left.startsWith(runId + "/") || p.right.startsWith(runId + "/")),
      ) ?? [];
    return [
      {
        id: d.question.id,
        title: d.question.title,
        reviews: rows.length,
        eligibleGrades: new Set(rows.flatMap((e) => e.voteIds)).size,
        pairVotes: d.quality
          ? new Set(pairs.flatMap((p) => p.votes.map((v) => v.voteId))).size
          : null,
      },
    ];
  });
}
