import { family } from "./audit.ts";
import type { RunSnapshot } from "./audit.ts";
import { checksRevision, eligibility, needsLook, version, wrongModel } from "./builds.ts";
import type { BuildChecks, EligibilityReason, SavedBuild } from "./builds.ts";
import { rollup } from "./costs.ts";
import { caseRevision } from "./identity.ts";
import { trialKey } from "./matrix.ts";
import { modelIdentity, modelName } from "./model-name.ts";
import { byVersion, versionNames, versionOf } from "./versions.ts";
import { proofReasons, proofStatus } from "./lens-proof.ts";
import type { ProofStatus } from "./lens-proof.ts";
import {
  asksLens,
  counts,
  currentLenses,
  failureText,
  guideRevision,
  judgeSeats,
  labelOf,
  lensKey,
  lensMethod,
  lensPlan,
  lensRounds,
  maxBuilds,
  modelUnknown,
  speaksFor,
  unusedReply,
} from "./lens-sessions.ts";
import type {
  CompletedSession,
  LensBuild,
  LensPlan,
  LensSession,
  Round,
  SavedSession,
} from "./lens-sessions.ts";
import type { Lens } from "./lenses.ts";
import { digest, link } from "./pairs.ts";
import type { Question } from "./question-schema.ts";
import { verdict } from "./question-report.ts";
import { axis, includesCase, matches } from "./questions.ts";
import type { Catalog, QuestionDetail } from "./questions.ts";
import type { Case, Id, Judge, Trial, Variant } from "./types.ts";
import { judgeKey } from "./votes.ts";

export type BuildSnapshot = RunSnapshot & {
  readonly builds?: ReadonlyArray<SavedBuild>;
  readonly lensSessions?: ReadonlyArray<SavedSession>;
};
type Reason = EligibilityReason | "changed_request" | "no_build_record";
export type Outcome = "passed" | "failed" | "unresolved";

export function isBuildQuestion(q: Question, cases: ReadonlyArray<Case>) {
  return cases.some((c) => c.build !== undefined && includesCase(q, c));
}
// A model answers for its code and for running out of time. Provider trouble,
// missing or stale checks and a substituted model say nothing about it.
const modelFailures: ReadonlySet<Reason> = new Set([
  "no_change",
  "no_delegation",
  "orchestrator_edit",
  "patch_invalid",
  "essential_failed",
]);
const excused: ReadonlySet<Reason> = new Set([
  "wrong_model",
  "mixed_models",
  "wrong_orchestrator",
  "wrong_builder",
  "unverified_roles",
  "orchestrator_shell_change",
  "changed_request",
  "build_failed",
  "build_interrupted",
  "quota_exhausted",
]);
export function buildOutcome(reasons: ReadonlyArray<Reason>): Outcome {
  if (!reasons.length) {
    return "passed";
  }
  if (reasons.some((r) => excused.has(r))) {
    return "unresolved";
  }
  // Running out of time needs no check to prove it.
  if (reasons.includes("build_timed_out")) {
    return "failed";
  }
  return !reasons.includes("stale_checks") && reasons.some((r) => modelFailures.has(r))
    ? "failed"
    : "unresolved";
}
export function checkCounts(checks: BuildChecks | null) {
  const waiting = !!checks && needsLook(checks);
  const count = (essential: boolean) => {
    const rows = checks?.checks.filter((c) => c.essential === essential) ?? [];
    const passed = rows.filter((c) => c.status === "passed").length;
    return {
      total: rows.length,
      passed: waiting ? 0 : passed,
      /** Passes by a patch that names the checks, until someone has looked at it. */
      unconfirmed: waiting ? passed : 0,
      failed: rows.filter((c) => c.status === "failed").length,
      didNotRun: rows.filter((c) => c.status === "did_not_run").length,
    };
  };
  return { essential: count(true), other: count(false) };
}

export type BuildEntry = {
  run: Id;
  trial: Trial;
  task: Case;
  key: Id;
  /** The model requested, which can be an alias. */
  model: string;
  builder?: string;
  /** The one version that answered, with the requested effort. Null when unknown or not as requested. */
  answered: string | null;
  /** A newer version answered the same request elsewhere, so this build can't speak for the model. */
  older: boolean;
  saved: SavedBuild | null;
  reasons: Array<Reason>;
  flags: ReadonlyArray<"model_unknown">;
  outcome: Outcome;
  patchSha256: string;
  patchPath: string;
  start: string;
  models: Array<string>;
};
export const startOf = (inputs?: SavedBuild["build"]["inputs"]) =>
  digest([
    inputs?.commit,
    inputs?.tree,
    inputs?.image,
    inputs?.dependenciesSha256,
    inputs?.opencode,
    inputs?.promptSha256,
  ]);
/** One trial of a build case, judged against the current case and its current checks. */
export function buildEntry(
  run: BuildSnapshot,
  trial: Trial,
  cases: ReadonlyArray<Case>,
  key?: (v: Variant) => Id,
): BuildEntry | null {
  const original = run.spec.cases.find((c) => c.id === trial.caseId);
  const variant = run.spec.variants.find((v) => v.id === trial.variantId);
  if (!original?.build || !variant) {
    return null;
  }
  const current = cases.find((c) => c.id === trial.caseId);
  const record = run.builds?.find((b) => b.build.trialKey === trialKey(trial)) ?? null;
  const same =
    !!current?.build &&
    caseRevision(current) === caseRevision(original) &&
    (!record || record.build.inputs.caseRevision === caseRevision(current));
  const rule = record
    ? eligibility(
        record.build,
        record.checks,
        current?.build ? checksRevision(current.build) : undefined,
      )
    : { reasons: ["no_build_record" as const], flags: [] };
  const reasons: Array<Reason> = [...(same ? [] : ["changed_request" as const]), ...rule.reasons];
  if (
    variant.builder &&
    record?.build.end.status === "finished" &&
    (!record.build.roles ||
      record.build.roles.builder.requested !== variant.builder ||
      record.build.model.requested !== variant.model)
  ) {
    reasons.push("unverified_roles");
  }
  const patch = record?.build.patch;
  const identity = record?.build.model;
  const [, effort] = variant.model.split("#");
  return {
    run: run.runId,
    trial,
    task: current ?? original,
    key: key ? key(variant) : variant.id,
    model: variant.model,
    builder: variant.builder,
    answered:
      identity?.status === "match"
        ? version(identity.answered[0].model) + (effort ? "#" + effort : "")
        : null,
    older: false,
    saved: record,
    reasons,
    flags: rule.flags,
    outcome: buildOutcome(reasons),
    patchSha256: patch?.status === "saved" ? patch.sha256 : "",
    patchPath: patch?.status === "saved" ? patch.path : "",
    start: startOf(record?.build.inputs),
    models: [
      variant.model,
      ...(variant.builder
        ? [variant.builder, ...(record?.build.roles?.builder.answered ?? []).map((a) => a.model)]
        : []),
      ...[...(identity?.answered ?? []), ...(identity?.auxiliary ?? [])].map((a) => a.model),
    ],
  };
}
function builderVersion(e: BuildEntry) {
  const answer = e.saved?.build.roles?.builder;
  return answer?.status === "match" ? version(answer.answered[0].model) : undefined;
}
export function entryName(e: BuildEntry) {
  const main = modelName(e.answered ?? e.model);
  if (!e.builder) {
    return main;
  }
  const name = builderVersion(e) ?? e.builder.split("#")[0];
  return main + " → " + modelName(name + "#" + e.builder.split("#")[1]);
}
const setupKey = (v: Variant, by: string) => (v.builder ? v.id : axis(v, by));
const requested = (e: BuildEntry) => e.model.split("#")[0];
/** An alias can move to a new version between builds. Only the newest one answers for the model. */
function markOlder(entries: Array<BuildEntry>) {
  const newest = new Map(
    [...Map.groupBy(entries, requested)].map(([model, rows]) => [
      model,
      rows
        .flatMap((e) => e.answered?.split("#")[0] ?? [])
        .toSorted(byVersion)
        .at(-1),
    ]),
  );
  for (const e of entries) {
    const actual = builderVersion(e);
    if (!e.builder || !actual) {
      continue;
    }
    const key = e.builder.split("#")[0],
      prior = newest.get(key);
    if (!prior || byVersion(prior, actual) < 0) {
      newest.set(key, actual);
    }
  }
  return entries.map((e) => ({
    ...e,
    older:
      (e.answered !== null && e.answered.split("#")[0] !== newest.get(requested(e))) ||
      !!(
        e.builder &&
        builderVersion(e) &&
        builderVersion(e) !== newest.get(e.builder.split("#")[0])
      ),
  }));
}
/** Every build the question selects, including those that can't be compared. */
export function buildEntries(
  q: Question,
  runs: ReadonlyArray<BuildSnapshot>,
  { cases }: Pick<Catalog, "cases">,
): Array<BuildEntry> {
  return markOlder(
    runs
      .filter((run) => run.spec.eval === q.selector.eval)
      .flatMap((run) =>
        run.trials.flatMap((trial) => {
          const variant = run.spec.variants.find((v) => v.id === trial.variantId);
          const entry = buildEntry(run, trial, cases, (v) => setupKey(v, q.compare.by));
          return entry && variant && matches(q, variant) && includesCase(q, entry.task)
            ? [entry]
            : [];
        }),
      ),
  );
}

/** The judges a build question asks. Both families are always there, whichever models built. */
export function lensPanel(q: Question, catalog: Pick<Catalog, "panels">) {
  const panel = catalog.panels.find((p) => p.id === q.selector.panel);
  const required = judgeSeats(panel?.judges ?? []);
  const problem = !q.settle.profile
    ? "Build questions need `settle: {profile: true}` instead of criteria."
    : !panel
      ? "Build questions need one panel."
      : panel.processReference
        ? "A build panel can't use a review process reference."
        : ["openai", "anthropic"].some((f) => !required.some((j) => family(j.model) === f))
          ? "The panel needs a GPT judge and a Claude judge."
          : null;
  return { panel, required, judges: [...required, ...(panel?.alsoCount ?? [])], problem };
}

type Attempt = { status: string; createdAt: number; session: string; costUsd: number | null };
export type LensTarget = {
  round: Round<BuildEntry>;
  judge: Judge;
  plan: LensPlan;
  asked: ReadonlyArray<Lens>;
  /** Sessions that reached a judge without a usable reply. */
  attempts: Array<Attempt>;
};
const newest = <T extends { createdAt: number }>(rows: ReadonlyArray<T>) =>
  rows.toSorted((a, b) => b.createdAt - a.createdAt);

export function lensReviews(
  q: Question,
  runs: ReadonlyArray<BuildSnapshot>,
  catalog: Pick<Catalog, "cases" | "panels">,
  lenses: ReadonlyArray<Lens> = currentLenses,
) {
  const entries = buildEntries(q, runs, catalog);
  const history = runs
    .flatMap((r) => r.lensSessions ?? [])
    .filter((s) => s.status === "corrupt" || s.question === q.id);
  const sessions = history.filter((s): s is LensSession => s.status !== "corrupt");
  const { panel, required, judges, problem } = lensPanel(q, catalog);
  const rounds = lensRounds(entries.filter((e) => e.outcome === "passed" && !e.older));
  const seats =
    panel && !problem
      ? rounds.flatMap((round) =>
          judges.map((judge, seat) => {
            const own = sessions.filter((s) => judgeKey(s.judge) === judgeKey(judge));
            const usable = newest(own.filter(counts)).filter((s) =>
              round.builds.some((b) => speaksFor(s, b)),
            );
            // Only a session that saw the whole round puts its builds on one scale.
            const missing = lenses.filter(
              (l) =>
                !usable.some((s) => asksLens(s, l) && round.builds.every((b) => speaksFor(s, b))),
            );
            const plan =
              missing.length && seat < required.length
                ? lensPlan(q.id, round, judge, panel.id, missing, seat)
                : null;
            const key = plan && lensKey(plan);
            const attempted = own.filter(
              (s) =>
                !counts(s) &&
                // A stop before the session opened spends nothing. A quota stop has its own hold.
                s.status !== "quota_exhausted" &&
                (s.status !== "interrupted" || !!s.sessionId || !!s.killed),
            );
            const failed = attempted.filter((s) => lensKey(s) === key);
            // These answered an older question, so they hold nothing back. Shown until one is asked anew.
            const failedBefore = attempted.filter(
              (s) =>
                s.promptVersion !== guideRevision(round.task) &&
                round.builds.every((b) => labelOf(s, b)),
            );
            // Another model answered. Paid for and kept, but never this judge's opinion.
            const excluded = own.filter(
              (s) =>
                s.status === "completed" &&
                wrongModel(s.answered) &&
                !failed.includes(s) &&
                round.builds.some((b) => speaksFor(s, b)),
            );
            return { round, judge, usable, missing, plan, failed, failedBefore, excluded };
          }),
        )
      : [];
  return {
    entries,
    rounds,
    seats,
    panel,
    required,
    judges,
    lenses,
    problem,
    sessions,
    corrupt: history.length - sessions.length,
  };
}
type Reviews = ReturnType<typeof lensReviews>;

export function pendingSessions({ seats }: Reviews): Array<LensTarget> {
  return seats.flatMap(({ round, judge, plan, missing, failed }) =>
    plan
      ? [
          {
            round,
            judge,
            plan,
            asked: missing,
            attempts: failed.map(({ status, createdAt, session, answered, metrics }) => ({
              status: wrongModel(answered) ?? status,
              createdAt,
              session,
              costUsd: money([metrics]).usd,
            })),
          },
        ]
      : [],
  );
}
/** Why a round can't be sent to any judge, or null. */
export function roundProblem(round: Round<LensBuild>) {
  return round.builds.length > maxBuilds
    ? {
        reason: "too_many_builds",
        detail: `${round.builds.length} builds; one session holds at most ${maxBuilds}`,
      }
    : null;
}

/** One judge's words about one build, taken from one session. */
function buildReview(
  s: CompletedSession,
  label: string,
  entry: BuildEntry,
  counted: ReadonlySet<string>,
  judges: ReadonlyArray<Judge>,
) {
  const said = s.result.builds.find((b) => b.label === label);
  if (!said) {
    return null;
  }
  const where = (c: string) => (c === label ? ("build" as const) : ("start" as const));
  const problems = said.problems.map(({ reproduction, ...p }) => {
    const reason = !reproduction ? "no_reproduction" : (s.proofs?.[p.id]?.reason ?? "not_rerun");
    return {
      ...p,
      status: proofStatus(reason),
      statusReason: reason,
      detail: proofReasons[reason],
      reproduction: reproduction && {
        ...reproduction,
        files: s.reproductions[p.id]?.files ?? [],
        runs: s.proofs?.[p.id]?.runs ?? [],
      },
    };
  });
  return {
    session: s.session,
    label,
    // A judge is its model and agent. A new ID only renames it.
    judge: judgeView(judges.find((j) => judgeKey(j) === judgeKey(s.judge)) ?? s.judge, s),
    modelUnknown: modelUnknown(s),
    sameFamily: relatives(s.judge, entry),
    wouldMerge: s.result.merge.build === label,
    createdAt: s.createdAt,
    scores: said.scores
      .filter((v) => counted.has(v.lens))
      .map((v) => {
        const behind = problems.filter((p) => v.problems.includes(p.id));
        return {
          ...v,
          cites: v.cites.map((c) => ({ ...c, in: where(c.in) })),
          support: !behind.length
            ? null
            : behind.every((p) => p.status === "proven")
              ? ("proven" as const)
              : ("unproven" as const),
        };
      }),
    problems,
    identityNotes: s.leaks[label] ?? [],
  };
}
type BuildReview = NonNullable<ReturnType<typeof buildReview>>;
/** What each judge last said about this build. A later session replaces an earlier one lens by lens. */
export function reviewsOf(
  sessions: ReadonlyArray<SavedSession>,
  entry: BuildEntry,
  judges: ReadonlyArray<Judge>,
  lenses: ReadonlyArray<Lens> = currentLenses,
): Array<BuildReview> {
  return [...Map.groupBy(sessions.filter(counts), (s) => judgeKey(s.judge)).values()].flatMap(
    (own) => {
      const open = new Set(lenses);
      return newest(own).flatMap((s) => {
        const label = speaksFor(s, entry);
        const asked = label ? [...open].filter((l) => asksLens(s, l)) : [];
        asked.forEach((l) => open.delete(l));
        const review =
          label && asked.length
            ? buildReview(s, label, entry, new Set(asked.map((l) => l.id)), judges)
            : null;
        return review ? [review] : [];
      });
    },
  );
}
/** Why this judge has no score on some lens of a build that can be reviewed, or null. */
export function whyNoScore(
  sessions: ReadonlyArray<LensSession>,
  entry: BuildEntry,
  judge: Judge,
  lenses: ReadonlyArray<Lens> = currentLenses,
) {
  const own = newest(
    sessions.filter(
      (s) =>
        judgeKey(s.judge) === judgeKey(judge) &&
        // A failure still explains the gap after the question has changed.
        (counts(s) ? speaksFor(s, entry) : labelOf(s, entry)),
    ),
  );
  if (lenses.every((l) => own.some((s) => counts(s) && asksLens(s, l)))) {
    return null;
  }
  const last = own.at(0);
  return !last || counts(last) ? "waiting" : (wrongModel(last.answered) ?? last.status);
}
/** Named by the version that last answered for this judge. */
export const namedJudge = (judge: Judge, sessions: ReadonlyArray<LensSession>) =>
  judgeView(
    judge,
    newest(
      sessions.filter((s) => judgeKey(s.judge) === judgeKey(judge) && !wrongModel(s.answered)),
    ).find(versionOf),
  );
function judgeView(judge: Judge, s?: LensSession) {
  return {
    id: judge.id,
    ...versionNames([{ model: judge.model, version: s && versionOf(s) }]).identity(judge.model),
    family: family(judge.model),
  };
}
function relatives(judge: Judge, entry: BuildEntry) {
  // The answering model counts too, when it is known.
  const known = entry.saved?.build.model.answered[0]?.model;
  return [
    entry.model,
    ...(entry.builder ? [entry.builder] : []),
    ...(known ? [`answered/${known}`] : []),
  ].some((m) => family(m) === family(judge.model));
}

/** Every attempt was paid for, whichever one counts. */
const spentOn = ({ saved, trial }: BuildEntry) => [
  saved?.build.metrics ?? trial.outcome.metrics,
  ...(saved?.earlier ?? []).map((b) => b.metrics),
];
function money(metrics: ReadonlyArray<Parameters<typeof rollup>[0][number]["metrics"]>) {
  const cost = rollup(metrics.map((m) => ({ metrics: m, fraction: 1 })));
  const { usd, billing, partial, notes } = cost;
  return { usd, billing, partial, notes };
}
const average = (xs: Array<number>) =>
  xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
function standing(entries: Array<BuildEntry>) {
  const count = (o: Outcome) => entries.filter((e) => e.outcome === o).length;
  const passed = count("passed"),
    failed = count("failed");
  return {
    total: entries.length,
    passed,
    failed,
    unresolved: count("unresolved"),
    passShare: passed + failed ? passed / (passed + failed) : null,
  };
}

// One build per model is an anecdote, whatever the question file says.
const minRepetitions = 2;
/** A score lowered for a problem nobody proved is shown, but nothing is worked out from it. */
const settled = (s: { support: "proven" | "unproven" | null }) => s.support !== "unproven";
/** Judges this far apart on one build and lens are worth a look. */
const wideGap = 2;
export function buildResults(
  q: Question,
  runs: ReadonlyArray<BuildSnapshot>,
  catalog: Catalog,
  lenses?: ReadonlyArray<Lens>,
) {
  const found = lensReviews(q, runs, catalog, lenses);
  const { entries, required, judges, seats } = found;
  const current = entries.filter((e) => !e.older);
  const keys = [
    ...new Set([
      ...catalog.variants.filter((v) => matches(q, v)).map((v) => setupKey(v, q.compare.by)),
      ...entries.map((e) => e.key),
    ]),
  ];
  const display = (key: Id) => {
    const own = current.filter((e) => e.key === key);
    const setup = catalog.variants.find((v) => matches(q, v) && setupKey(v, q.compare.by) === key);
    if (own[0]?.builder) {
      return entryName(own.find((e) => e.answered) ?? own[0]);
    }
    if (setup?.builder) {
      return modelName(setup.model) + " → " + modelName(setup.builder);
    }
    const model = own.find((e) => e.answered)?.answered ?? own[0]?.model ?? setup?.model;
    return model && q.compare.by === "model" ? modelName(model) : key;
  };
  const reviewed = new Set(found.rounds.flatMap((r) => r.builds));
  const reviews = new Map(
    entries.map((e) => [
      e,
      reviewed.has(e)
        ? seats
            .filter((s) => s.round.builds.includes(e))
            .flatMap((s) => reviewsOf(s.usable, e, judges, found.lenses))
        : [],
    ]),
  );
  const said = (e: BuildEntry, judge: Judge) =>
    (reviews.get(e) ?? [])
      .filter((r) => r.judge.model === judge.model && r.judge.id === judge.id)
      .flatMap((r) => r.scores);
  const disagreements = current.flatMap((e) =>
    found.lenses.flatMap((lens) => {
      const scores = judges.flatMap((judge) =>
        said(e, judge).flatMap((s) =>
          s.lens === lens.id && s.score !== null && settled(s)
            ? [{ judge: judge.id, score: s.score }]
            : [],
        ),
      );
      const points = scores.map((s) => s.score);
      const gap = Math.max(...points) - Math.min(...points);
      return gap >= wideGap ? [{ build: link(e), key: e.key, lens: lens.id, gap, scores }] : [];
    }),
  );
  const { minCases } = q.settle,
    minReps = Math.max(minRepetitions, q.settle.minReps);
  const models = keys.map((key) => {
    const own = current.filter((e) => e.key === key);
    const older = entries.filter((e) => e.older && e.key === key);
    const cost = money(own.flatMap(spentOn));
    // A build without a price would make the others look cheaper.
    const priced = own.filter((e) => money(spentOn(e)).usd !== null).length;
    const judged = own.filter((e) => required.length && required.every((j) => said(e, j).length));
    const covered = [...Map.groupBy(judged, (e) => e.task.id).values()];
    const problems = own.flatMap((e) => reviews.get(e) ?? []).flatMap((r) => r.problems);
    const count = (status: ProofStatus) => problems.filter((p) => p.status === status).length;
    return {
      key,
      displayName: display(key),
      builds: standing(own),
      /** Builds by earlier versions of this model. Listed, never counted. */
      olderVersions: [...Map.groupBy(older, entryName)]
        .map(([name, rows]) => ({ displayName: name, builds: standing(rows) }))
        .sort((a, b) => byVersion(b.displayName, a.displayName)),
      unknownModel: own.filter((e) => e.flags.length).length,
      cost: {
        ...cost,
        usdPerBuild: cost.usd === null || !priced ? null : cost.usd / priced,
      },
      // A killed runner left no time behind.
      wallMsPerBuild: average(
        own.map((e) => e.saved?.build.wallMs ?? e.trial.outcome.wallMs).filter((ms) => ms > 0),
      ),
      /** Features with enough fully judged builds, against how many the question asks for. */
      early: covered.filter((rows) => rows.length >= minReps).length < minCases,
      lenses: found.lenses.map((lens) => ({
        lens: lens.id,
        judges: judges.map((judge) => {
          const all = own.flatMap((e) =>
            said(e, judge).flatMap((s) =>
              s.lens === lens.id
                ? [
                    {
                      build: link(e),
                      score: s.score,
                      support: s.support,
                      same: relatives(judge, e),
                    },
                  ]
                : [],
            ),
          );
          const scores = all.flatMap(({ build, score, support }) =>
            score === null ? [] : [{ build, score, support }],
          );
          const counted = scores.filter(settled);
          return {
            judge: judge.id,
            sameFamily: own.some((e) => relatives(judge, e)),
            builds: counted.length,
            scores,
            mean: average(counted.map((s) => s.score)),
            cantTell: all.length - scores.length,
            /** Scores resting on an unproven problem. Listed, never in the mean. */
            unproven: scores.length - counted.length,
          };
        }),
        disagreements: disagreements.filter((d) => d.key === key && d.lens === lens.id).length,
      })),
      mergePicks: judges.map((judge) => {
        const asked = seats.flatMap((s) => {
          const build = s.round.builds.find((b) => b.key === key);
          const session = build && s.usable.find((u) => speaksFor(u, build));
          return s.judge === judge && session && build
            ? [{ session, label: speaksFor(session, build) }]
            : [];
        });
        return {
          judge: judge.id,
          picked: asked.filter(({ session, label }) => session.result.merge.build === label).length,
          sessions: asked.length,
        };
      }),
      problems: {
        proven: count("proven"),
        not_reproduced: count("not_reproduced"),
        not_proven: count("not_proven"),
      },
    };
  });

  const counted = new Set([...reviews.values()].flatMap((rows) => rows.map((r) => r.session)));
  const named = new Map(entries.map((e) => [link(e), entryName(e)]));
  const builds = (unblind: Record<string, string>, judged: boolean) =>
    Object.entries(unblind).map(([label, build]) => ({
      label: judged ? label : null,
      build,
      displayName: named.get(build) ?? build,
    }));
  /** What a session that doesn't count had to say, resolved to the build it meant. */
  const unused = (s?: LensSession) => {
    const reply = s && unusedReply(s);
    const label = reply?.merge?.label;
    return reply
      ? {
          ...reply,
          merge: reply.merge && { ...reply.merge, build: label ? s.unblind[label] : null },
        }
      : null;
  };
  const sessions = seats.flatMap((seat) => {
    const { round, judge, usable, plan, excluded } = seat;
    const failed = seat.failed.length ? seat.failed : seat.failedBefore;
    const common = { caseId: round.task.id, round: round.round, judge: judge.id };
    const refused = plan && roundProblem(round);
    const [last] = newest(failed);
    return [
      ...usable
        .filter((s) => counted.has(s.session))
        .map((s) => {
          const { build, reason } = s.result.merge;
          return {
            id: s.session,
            ...common,
            status: "judged" as const,
            builds: builds(s.unblind, true),
            merge: { build: build && s.unblind[build], label: build, reason },
            failedAttempts: 0,
            lastFailure: null,
            unused: null,
            refused: null,
            modelUnknown: modelUnknown(s),
            cost: money([s.metrics]),
            wallMs: s.wallMs,
            createdAt: s.createdAt,
          };
        }),
      ...excluded.map((s) => ({
        id: s.session,
        ...common,
        status: "excluded" as const,
        builds: builds(s.unblind, true),
        merge: null,
        failedAttempts: 1,
        lastFailure: failureText(s),
        unused: unused(s),
        refused: null,
        modelUnknown: false,
        cost: money([s.metrics]),
        wallMs: s.wallMs,
        createdAt: s.createdAt,
      })),
      ...(plan
        ? [
            {
              // Preserve historical report links. Dispatch always uses the owned plan key.
              id: seat.failed.length && last?.legacyKey ? last.legacyKey : lensKey(plan),
              ...common,
              status: refused
                ? ("refused" as const)
                : last
                  ? ("failed" as const)
                  : ("waiting" as const),
              // A kept reply names builds by the letters of its own session.
              builds: builds((last ?? plan).unblind, !!last),
              merge: null,
              failedAttempts: failed.length,
              lastFailure: last ? failureText(last) : null,
              unused: unused(last),
              refused,
              modelUnknown: false,
              cost: money(failed.map((s) => s.metrics)),
              wallMs: failed.reduce((n, s) => n + s.wallMs, 0),
              createdAt: last?.createdAt ?? null,
            },
          ]
        : []),
    ];
  });
  const links = new Set(entries.map(link));
  const mine = found.sessions.filter((s) => Object.values(s.unblind).some((b) => links.has(b)));
  return {
    method: lensMethod,
    problem: found.problem,
    lenses: found.lenses.map(({ id, name, asks, version, anchors }) => ({
      id,
      name,
      asks,
      version,
      anchors,
    })),
    judges: judges.map((j) => namedJudge(j, mine)),
    checks: standing(current),
    models,
    disagreements: disagreements.map(({ key: _, ...d }) => d),
    sessions,
    entries: entries.map((e) => ({
      ...entryView(e),
      olderVersion: e.older,
      reviews: (reviews.get(e) ?? []).map((r) => ({
        ...r,
        problems: r.problems.map(({ reproduction: _, ...p }) => p),
      })),
    })),
    judging: {
      cost: money(mine.map((s) => s.metrics)),
      wallMs: mine.reduce((n, s) => n + s.wallMs, 0),
      requests: mine.length,
      counted: counted.size,
      failed: mine.filter((s) => !counts(s)).length,
      /** Finished sessions about other patches, lenses or instructions. Kept, never counted. */
      superseded: mine.filter((s) => counts(s) && !counted.has(s.session)).length,
      unreadable: found.corrupt,
    },
  };
}
export type BuildResults = ReturnType<typeof buildResults>;
export function entryView(e: BuildEntry) {
  const { build, checks } = e.saved ?? { build: null, checks: null };
  return {
    id: link(e),
    runId: e.run,
    trialKey: trialKey(e.trial),
    caseId: e.task.id,
    rep: e.trial.rep,
    key: e.key,
    displayName: entryName(e),
    outcome: e.outcome,
    reasons: e.reasons,
    end: build?.end.status ?? null,
    checks: checkCounts(checks),
    mentions: checks?.mentions ?? [],
    model: modelView(e),
    roles: build?.roles,
    patch:
      build?.patch.status === "saved"
        ? { files: build.patch.files, added: build.patch.added, removed: build.patch.removed }
        : null,
    cost: money(spentOn(e)),
    // Zero means the runner was killed and nobody knows.
    wallMs: (build?.wallMs ?? e.trial.outcome.wallMs) || null,
  };
}
export function modelView(e: BuildEntry) {
  const model = e.saved?.build.model;
  return {
    requested: modelIdentity(e.model),
    answered: model?.answered ?? [],
    status: model?.status ?? ("unknown" as const),
    /** Side requests, such as titles. Null means not recorded, not none. */
    auxiliary: model?.auxiliary ?? null,
  };
}

/** Replace the review-shaped answer of a build question. Other questions pass through untouched. */
export function withBuildResults(
  detail: QuestionDetail,
  runs: ReadonlyArray<BuildSnapshot>,
  catalog: Catalog,
): QuestionDetail & { builds?: BuildResults } {
  const q = detail.question;
  if (!q.settle.profile && !isBuildQuestion(q, catalog.cases)) {
    return detail;
  }
  const builds = buildResults(q, runs, catalog);
  const { checks, models, sessions, problem } = builds;
  const early = models.filter((m) => m.early);
  const status = early.length || !models.length ? ("insufficient" as const) : ("met" as const);
  const state = status === "met" ? "Profile" : "Too early";
  const count = (s: (typeof sessions)[number]["status"]) =>
    sessions.filter((v) => v.status === s).length;
  const current = builds.entries.filter((e) => !e.olderVersion && e.outcome === "unresolved");
  const isOther = (e: (typeof current)[number]) =>
    e.reasons.some(
      (r) =>
        r === "wrong_model" ||
        r === "mixed_models" ||
        r === "wrong_builder" ||
        r === "wrong_orchestrator",
    );
  const other = current.filter(isOther).length;
  const naming = current.filter((e) => !isOther(e) && e.reasons.includes("mentions_checks")).length;
  const gap = (text: string) => ({ text, estUsd: null, billing: "unknown" });
  const gaps = [
    ...(problem ? [gap(problem)] : []),
    ...(other ? [gap(`${other} of ${checks.total} builds were answered by another model.`)] : []),
    ...(naming
      ? [
          gap(
            `${naming} of ${checks.total} builds name the checks. Look at them, then accept them.`,
          ),
        ]
      : []),
    ...(checks.unresolved > other + naming
      ? [
          gap(
            `${checks.unresolved - other - naming} of ${checks.total} builds have no usable check result.`,
          ),
        ]
      : []),
    ...(count("waiting") ? [gap(`${plural(count("waiting"), "judge session")} missing.`)] : []),
    ...(count("failed") ? [gap(`${plural(count("failed"), "judge session")} failed.`)] : []),
    ...(count("refused")
      ? [gap(`${plural(count("refused"), "judge session")} can't run as they are.`)]
      : []),
    ...(early.length
      ? [gap(`${early.length} of ${models.length} models need more judged builds.`)]
      : []),
  ];
  return {
    ...detail,
    builds,
    quality: null,
    // Review arms pool every version of a model; `builds.models` replaces them.
    arms: [],
    referencedReviews: builds.entries.length,
    gapCounts: undefined,
    assessments: undefined,
    olderVersions: [],
    versionNotes: [],
    // Builds carry these with each of their prices.
    costNotes: [],
    comparisons: [],
    optionalGrades: undefined,
    status,
    state,
    // A profile has no winner to lean towards.
    verdict: { ...verdict(status, state), lean: null },
    leaning: null,
    headline: checks.total
      ? `${checks.passed} of ${checks.total} builds passed the essential checks`
      : "No builds yet",
    missing: gaps.length ? gaps.map((g) => g.text).join("\n") : null,
    criteria: [],
    confidence: {
      value: models.length ? Math.round((100 * (models.length - early.length)) / models.length) : 0,
      limitedBy: { criterionId: q.id, factor: "coverage" },
    },
    gaps,
  };
}

export function formatBuildResults(b: BuildResults) {
  const usd = (n: number | null) => (n === null ? "unknown" : `$${n.toFixed(4)}`);
  const judge = (id: string) => b.judges.find((j) => j.id === id)?.displayName ?? id;
  const build = (id: string) => {
    const e = b.entries.find((v) => v.id === id);
    return e ? `${e.displayName} on ${e.caseId} (${e.rep})` : id;
  };
  return [
    "",
    "Builds | Passed | Failed | No result | USD/build | Min/build",
    "---|---|---|---|---|---",
    ...b.models.map((m) =>
      [
        `${m.displayName}${m.unknownModel ? ` (answering model unknown: ${m.unknownModel})` : ""}`,
        `${m.builds.passed}/${m.builds.total}`,
        m.builds.failed,
        m.builds.unresolved,
        usd(m.cost.usdPerBuild) + (m.cost.partial ? " (partial)" : ""),
        m.wallMsPerBuild === null ? "unknown" : (m.wallMsPerBuild / 60_000).toFixed(1),
      ].join(" | "),
    ),
    "",
    `Each lens is scored 1 to 5 by ${b.judges.map((j) => j.displayName).join(" / ")}. * was lowered for an unproven problem, so it isn't averaged. = same family as the builder. Lenses are never added up.`,
    "",
    ["Lens", ...b.models.map((m) => m.displayName + (m.early ? " (too early)" : ""))].join(" | "),
    ["---", ...b.models.map(() => "---")].join("|"),
    ...b.lenses.map((lens, i) =>
      [
        lens.name,
        ...b.models.map((m) =>
          m.lenses[i].judges
            .map((j) => {
              const unproven = j.scores.flatMap((s) => (settled(s) ? [] : [`${s.score}*`]));
              const mean =
                j.mean === null
                  ? []
                  : [`${Number(j.mean.toFixed(1))}${j.sameFamily ? "=" : ""} (n=${j.builds})`];
              return [...mean, ...unproven].join(" ") || "–";
            })
            .join(" / "),
        ),
      ].join(" | "),
    ),
    "",
    ...b.models.map(
      (m) =>
        `- ${m.displayName}: ${m.mergePicks.map((p) => `${judge(p.judge)} would merge ${p.picked} of ${p.sessions}`).join(", ")}; problems: ${m.problems.proven} proven, ${m.problems.not_reproduced} not reproduced, ${m.problems.not_proven} not proven`,
    ),
    ...b.disagreements.map(
      (d) =>
        `- Judges disagree on ${d.lens} for ${build(d.build)}: ${d.scores.map((s) => `${judge(s.judge)} ${s.score}`).join(", ")}`,
    ),
    ...b.sessions.map((s) =>
      s.status === "judged"
        ? `- ${s.caseId} round ${s.round}, ${judge(s.judge)} would merge ${s.merge?.build ? build(s.merge.build) : "none"}${s.modelUnknown ? " (answering model unknown)" : ""}: ${s.merge?.reason} [${s.builds.map((v) => `${v.label} = ${v.displayName}`).join(", ")}]`
        : `- ${s.caseId} round ${s.round}, ${judge(s.judge)}: ${s.refused?.detail ?? (s.lastFailure ? `${s.lastFailure}. ${usd(s.cost.usd)}${s.cost.partial ? " (partial)" : ""}${s.unused ? ". Its reply was kept but not counted" : ""}` : "not judged yet")}`,
    ),
    ...b.entries.flatMap((e) =>
      e.reviews.flatMap((r) =>
        r.problems.map(
          (p) =>
            `- ${build(e.id)}, ${p.lens}, ${p.status.replaceAll("_", " ")}: ${p.title} (${p.path}). ${p.detail} Reported by ${r.judge.displayName} as ${p.id}.`,
        ),
      ),
    ),
    ...b.models.flatMap((m) =>
      m.olderVersions.map(
        (v) =>
          `- Older version, not counted: ${v.displayName}, ${v.builds.passed} of ${v.builds.total} builds passed`,
      ),
    ),
    ...b.entries
      .filter((e) => e.outcome !== "passed" && !e.olderVersion)
      .map((e) => {
        const named = e.reasons.includes("mentions_checks")
          ? e.mentions.map((m) => `; ${m.path}:${m.line} ${m.text}`).join("")
          : "";
        return `- ${e.id}: ${e.outcome} (${e.reasons.join(", ")})${named}`;
      }),
    ...new Set(b.models.flatMap((m) => m.cost.notes).concat(b.judging.cost.notes)),
    `Judge sessions: ${b.judging.counted} counted, ${b.judging.superseded} superseded, ${b.judging.failed} failed, ${b.judging.unreadable} unreadable; ${usd(b.judging.cost.usd)}`,
  ];
}
