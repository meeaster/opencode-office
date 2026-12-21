import { family } from "./audit.ts";
import type { RunSnapshot } from "./audit.ts";
import { checksRevision, eligibility, version } from "./builds.ts";
import type { BuildChecks, EligibilityReason, SavedBuild } from "./builds.ts";
import { rollup } from "./costs.ts";
import { caseRevision } from "./identity.ts";
import { trialKey } from "./matrix.ts";
import { modelIdentity, modelName } from "./model-name.ts";
import { byVersion, versionNames, versionOf } from "./versions.ts";
import { digest, link, matchPairs, pairKey } from "./pairs.ts";
import { patchMethod, patchPlan } from "./patch-pairs.ts";
import type { CompletedPatchVote, PatchPair, PatchVote, SavedPatchVote } from "./patch-pairs.ts";
import { estimate, modelDecision } from "./quality.ts";
import type { Question } from "./question-schema.ts";
import { verdict } from "./question-report.ts";
import { axis, includesCase, matches } from "./questions.ts";
import type { Catalog, QuestionDetail } from "./questions.ts";
import type { Case, GradePlan, Id, Judge, Trial, Variant } from "./types.ts";
import { exclusion, judgeKey, latestVotes } from "./votes.ts";

export type BuildSnapshot = RunSnapshot & {
  readonly builds?: ReadonlyArray<SavedBuild>;
  readonly patchVotes?: ReadonlyArray<SavedPatchVote>;
};
type Reason = EligibilityReason | "changed_request" | "no_build_record";
export type Outcome = "passed" | "failed" | "unresolved";

export function isBuildQuestion(q: Question, cases: ReadonlyArray<Case>) {
  return cases.some((c) => c.build !== undefined && includesCase(q, c));
}
// A model answers for its code and for running out of time. Provider trouble,
// missing or stale checks and a substituted model say nothing about it.
const modelFailures: ReadonlySet<Reason> = new Set([
  "build_timed_out",
  "no_change",
  "patch_invalid",
  "essential_failed",
]);
const excused: ReadonlySet<Reason> = new Set([
  "wrong_model",
  "mixed_models",
  "changed_request",
  "stale_checks",
]);
export function buildOutcome(reasons: ReadonlyArray<Reason>): Outcome {
  if (!reasons.length) {
    return "passed";
  }
  return reasons.some((r) => modelFailures.has(r)) && !reasons.some((r) => excused.has(r))
    ? "failed"
    : "unresolved";
}
export function checkCounts(checks: BuildChecks | null) {
  const count = (essential: boolean) => {
    const rows = checks?.checks.filter((c) => c.essential === essential) ?? [];
    return {
      total: rows.length,
      passed: rows.filter((c) => c.status === "passed").length,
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
  models: Array<string>;
};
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
  const patch = record?.build.patch;
  const identity = record?.build.model;
  const [, effort] = variant.model.split("#");
  return {
    run: run.runId,
    trial,
    task: current ?? original,
    key: key ? key(variant) : variant.id,
    model: variant.model,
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
    models: [
      variant.model,
      ...[...(identity?.answered ?? []), ...(identity?.auxiliary ?? [])].map((a) => a.model),
    ],
  };
}
export const entryName = (e: BuildEntry) => modelName(e.answered ?? e.model);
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
  return entries.map((e) => ({
    ...e,
    older: e.answered !== null && e.answered.split("#")[0] !== newest.get(requested(e)),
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
          const entry = buildEntry(run, trial, cases, (v) => axis(v, q.compare.by));
          return entry && variant && matches(q, variant) && includesCase(q, entry.task)
            ? [entry]
            : [];
        }),
      ),
  );
}

function relation(judge: Judge, left: string, right: string) {
  const same = (model: string) => family(model) === family(judge.model);
  return same(left) ? (same(right) ? "both" : "arm") : same(right) ? "against" : "none";
}
function related(entry: BuildEntry) {
  // The answering model counts too, when it is known.
  const known = entry.saved?.build.model.answered[0]?.model;
  return known && !known.includes("/") ? `answered/${known}` : entry.model;
}
/** Both families are always asked, whichever models built the patches. */
export function patchPanel(q: Question, catalog: Pick<Catalog, "panels">) {
  const panel = catalog.panels.find((p) => p.id === q.quality?.panel);
  const judges = [...new Map(panel?.judges.map((j) => [judgeKey(j), j])).values()];
  const problem = !q.quality
    ? "Build questions need a quality panel and preference rules."
    : !panel
      ? `Missing panel ${q.quality.panel}.`
      : panel.processReference
        ? "A patch comparison panel can't use a review process reference."
        : ["openai", "anthropic"].some((f) => !judges.some((j) => family(j.model) === f))
          ? "The panel needs a GPT judge and a Claude judge."
          : null;
  return { panel, judges, problem };
}

type Attempt = { status: PatchVote["status"]; createdAt: number; voteId: string };
export type PatchTarget = {
  pair: { left: BuildEntry; right: BuildEntry };
  judge: Judge;
  plan: GradePlan;
  /** Requests that reached a judge without a usable answer. */
  attempts: Array<Attempt>;
};
const sameStart = ({ saved }: BuildEntry) => {
  const i = saved?.build.inputs;
  return digest([
    i?.commit,
    i?.tree,
    i?.image,
    i?.dependenciesSha256,
    i?.opencode,
    i?.promptSha256,
  ]);
};

/**
 * Who sees which patch first. The GPT and Claude judges always see a pair in
 * opposite orders, and the order alternates across cases, repetitions, draws and
 * matchups. An order already used for a pair is kept, so builds that arrive later
 * can't invalidate its votes.
 */
function patchOrders(
  q: Question,
  cases: ReadonlyArray<Case>,
  judges: ReadonlyArray<Judge>,
  pairs: ReadonlyArray<{ left: BuildEntry; right: BuildEntry }>,
  votes: ReadonlyArray<PatchVote>,
) {
  const required = ["openai", "anthropic"].flatMap(
    (f) => judges.find((j) => family(j.model) === f) ?? [],
  );
  const seats = [...new Set([...required, ...judges].map(judgeKey))];
  const turn = (judge: Judge, draw: number) => seats.indexOf(judgeKey(judge)) + Math.abs(draw);
  // Positions come from the builds, never from which side a rule calls the arm.
  const ranks = [
    ...new Set(
      q.settle.criteria.flatMap((c) => ("arm" in c && "against" in c ? [c.arm, c.against] : [])),
    ),
  ].sort();
  const caseIds = cases
    .filter((c) => includesCase(q, c))
    .map((c) => c.id)
    .sort();
  const rows = pairs
    .map((pair) => {
      const [low, high] = [pair.left, pair.right].toSorted(
        (a, b) => ranks.indexOf(a.key) - ranks.indexOf(b.key),
      );
      return { pair, low, high };
    })
    .sort((a, b) => a.low.trial.rep - b.low.trial.rep || link(a.low).localeCompare(link(b.low)));
  return new Map(
    [...Map.groupBy(rows, (r) => r.low.task.id)].flatMap(([caseId, group]) =>
      group.map(({ pair, low, high }, position) => {
        const used = votes
          .filter((v) => seats.includes(judgeKey(v.judge)) && ownVote(pair, v))
          .toSorted((a, b) => a.createdAt - b.createdAt);
        const lowFirst = (v: PatchVote) => v.unblind.A === link(low);
        const base =
          caseIds.indexOf(caseId) + ranks.indexOf(low.key) + ranks.indexOf(high.key) + position;
        const first = (judge: Judge, draw: number) => {
          const same = used.filter((v) => v.draw === draw);
          const own = same.find((v) => judgeKey(v.judge) === judgeKey(judge));
          const [anchor = used[0]] = same;
          const lead = anchor ? Number(!lowFirst(anchor)) + turn(anchor.judge, anchor.draw) : base;
          const showLow = own ? lowFirst(own) : (lead + turn(judge, draw)) % 2 === 0;
          return link(showLow ? low : high);
        };
        return [pair, first] as const;
      }),
    ),
  );
}
function ownVote(pair: PatchTarget["pair"], v: PatchVote) {
  const keys = [link(pair.left), link(pair.right)];
  return keys.includes(v.unblind.A) && keys.includes(v.unblind.B);
}

export function patchMatchups(
  q: Question,
  runs: ReadonlyArray<BuildSnapshot>,
  catalog: Pick<Catalog, "cases" | "panels">,
) {
  const entries = buildEntries(q, runs, catalog);
  const history = runs.flatMap((r) => r.patchVotes ?? []);
  const votes = history.filter((v): v is PatchVote => v.status !== "corrupt");
  const completed = votes.filter((v): v is CompletedPatchVote => v.status === "completed");
  const { panel, judges, problem } = patchPanel(q, catalog);
  const groups = !panel
    ? []
    : q.settle.criteria.flatMap((rule) => {
        if (rule.kind !== "preference" && rule.kind !== "reviewer_effort") {
          return [];
        }
        const side = (key: Id) =>
          entries.filter(
            (e) =>
              e.outcome === "passed" &&
              !e.older &&
              e.key === key &&
              (rule.kind !== "preference" || !rule.model || rule.model === e.model),
          );
        const right = Map.groupBy(side(rule.against), sameStart);
        const pairs = [...Map.groupBy(side(rule.arm), sameStart)].flatMap(([start, left]) =>
          matchPairs(left, right.get(start) ?? [], completed),
        );
        const orders = patchOrders(q, catalog.cases, judges, pairs, votes);
        return [
          {
            rule,
            pairs: pairs.map((pair) => {
              const own = votes.filter((v) => ownVote(pair, v));
              const first = orders.get(pair);
              if (!first) {
                throw Error("Missing patch order");
              }
              const plan = (judge: Judge, draw: number) =>
                patchPlan(pair satisfies PatchPair, judge, panel.id, draw, first(judge, draw));
              // Which patch came first never decides whether a vote counts.
              const current = (v: PatchVote) =>
                judges.some((judge) => {
                  const p = patchPlan(pair, judge, panel.id, v.draw, v.unblind.A);
                  return pairKey(p) === pairKey(v) && !exclusion({ ...v, status: "completed" }, p);
                });
              const counted = latestVotes(
                own
                  .filter((v): v is CompletedPatchVote => v.status === "completed")
                  .filter(current),
                (v) => v,
              );
              return { pair, votes: counted, own, plan };
            }),
          },
        ];
      });
  return { entries, groups, panel, judges, problem, votes, corrupt: history.length - votes.length };
}
type Matchups = ReturnType<typeof patchMatchups>;

/** Requests still needed for one draw. Earlier unsuccessful attempts travel with them. */
export function pendingPatches({ groups, judges }: Matchups, draw: number): Array<PatchTarget> {
  const seen = new Set<string>();
  return groups.flatMap(({ pairs }) =>
    pairs.flatMap(({ pair, votes, own, plan }) =>
      judges.flatMap((judge) => {
        const target = plan(judge, draw);
        const key = pairKey(target);
        if (
          seen.has(key) ||
          votes.some((v) => v.draw === draw && judgeKey(v.judge) === judgeKey(judge))
        ) {
          return [];
        }
        seen.add(key);
        const attempts = own
          .filter(
            (v) =>
              pairKey(v) === key &&
              // A stop before the request left spends nothing. A quota stop has its own hold.
              v.status !== "quota_exhausted" &&
              (v.status !== "interrupted" || !!v.sessionId),
          )
          .map(({ status, createdAt, voteId }) => ({ status, createdAt, voteId }));
        return [{ pair, judge, plan: target, attempts }];
      }),
    ),
  );
}

function money(metrics: ReadonlyArray<Parameters<typeof rollup>[0][number]["metrics"]>) {
  const { usd, billing, partial } = rollup(metrics.map((m) => ({ metrics: m, fraction: 1 })));
  return { usd, billing, partial };
}
const average = (xs: Array<number>) =>
  xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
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

function publicVote(v: CompletedPatchVote, left: BuildEntry, right: BuildEntry) {
  const side = (label: "A" | "B") =>
    v.unblind[label] === link(left) ? ("arm" as const) : ("against" as const);
  const where = (label: "A" | "B" | "source") => (label === "source" ? label : side(label));
  const prefer = (p: "A" | "B" | "none") => (p === "none" ? p : side(p));
  return {
    voteId: v.voteId,
    judge: {
      ...versionNames([{ model: v.judge.model, version: versionOf(v) }]).identity(v.judge.model),
      family: family(v.judge.model),
    },
    version: versionOf(v),
    /** Which side, if any, came from the judge's own model family. */
    sameFamily: relation(v.judge, related(left), related(right)),
    draw: v.draw,
    createdAt: v.createdAt,
    /** The judge's text says A and B. */
    labels: { A: side("A"), B: side("B") },
    preferred: prefer(v.result.preference),
    reason: v.result.reason,
    aspects: v.result.aspects.map((a) => ({
      aspect: a.aspect,
      preferred: prefer(a.preference),
      reason: a.reason,
      cites: a.cites.map((c) => ({
        side: where(c.in),
        path: c.path,
        quote: c.quote,
        verified: c.verified,
      })),
    })),
    unverifiedBugClaims: v.result.suspectedBugs.map((b) => ({
      side: side(b.patch),
      path: b.path,
      quote: b.quote,
      quoteFound: b.verified,
      claim: b.claim,
    })),
    identityNotes: (["A", "B"] as const).flatMap((label) =>
      v.leaks[label].map((l) => ({ side: side(label), ...l })),
    ),
    costUsd: v.metrics.estimatedCost + v.metrics.reportedCost,
    costPartial: v.metrics.partial,
    wallMs: v.wallMs,
  };
}

export type PairProblem = (
  pair: PatchPair,
  plan: GradePlan,
) => { reason: string; detail: string } | null;
// One build per model is an anecdote, whatever the question file says.
const minRepetitions = 2;
export function buildResults(
  question: Question,
  runs: ReadonlyArray<BuildSnapshot>,
  catalog: Catalog,
  problemFor: PairProblem = () => null,
) {
  const q: Question = {
    ...question,
    settle: {
      ...question.settle,
      minReps: Math.max(minRepetitions, question.settle.minReps),
    },
  };
  const found = patchMatchups(q, runs, catalog);
  const { entries, judges } = found;
  const current = entries.filter((e) => !e.older);
  const keys = [
    ...new Set([
      ...q.settle.criteria.flatMap((c) => [
        ...("arm" in c ? [c.arm] : []),
        ...("against" in c ? [c.against] : []),
      ]),
      ...entries.map((e) => e.key),
    ]),
  ];
  const display = (key: Id) => {
    const own = current.filter((e) => e.key === key);
    const model =
      own.find((e) => e.answered)?.answered ??
      own[0]?.model ??
      catalog.variants.find((v) => matches(q, v) && axis(v, q.compare.by) === key)?.model;
    return model && q.compare.by === "model" ? modelName(model) : key;
  };
  const models = keys.map((key) => {
    const own = current.filter((e) => e.key === key);
    const older = entries.filter((e) => e.older && e.key === key);
    const metrics = own.map((e) => e.saved?.build.metrics ?? e.trial.outcome.metrics);
    const cost = money(metrics);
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
        usdPerBuild: cost.usd === null || !own.length ? null : cost.usd / own.length,
      },
      wallMsPerBuild: average(own.map((e) => e.saved?.build.wallMs ?? e.trial.outcome.wallMs)),
    };
  });

  const matchups = found.groups.map(({ rule, pairs }) => {
    const rows = pairs.map(({ pair, votes, own, plan }) => {
      const { left, right } = pair;
      const seat = (v: CompletedPatchVote) =>
        judges.findIndex((j) => judgeKey(j) === judgeKey(v.judge));
      const ordered = votes.toSorted((a, b) => seat(a) - seat(b) || a.draw - b.draw);
      const shown = ordered.map((v) => {
        const vote = publicVote(v, left, right);
        return {
          ...vote,
          counted: q.judgePolicy === "all" || vote.sameFamily === "none",
          key: judgeKey(v.judge),
        };
      });
      const missing = judges.filter((j) => !shown.some((v) => v.key === judgeKey(j)));
      const refused = missing.length ? problemFor(pair, plan(missing[0], 1)) : null;
      return {
        caseId: left.task.id,
        arm: link(left),
        against: link(right),
        status: refused
          ? ("refused" as const)
          : missing.length
            ? ("waiting" as const)
            : ("judged" as const),
        refused,
        missingJudges: missing.map((j) => modelName(j.model)),
        failedAttempts: own.filter((v) => v.status !== "completed").length,
        votes: shown,
      };
    });
    const ballots = (counted: (v: (typeof rows)[number]["votes"][number]) => boolean) =>
      rows.map((r, i) => ({
        caseId: r.caseId,
        complete: r.status === "judged",
        votes: r.votes.filter(counted).map((v) => ({
          judge: pairs[i].votes.find((p) => p.voteId === v.voteId)?.judge ?? judges[0],
          preferred: v.preferred,
          differences: [],
        })),
      }));
    const bar = q.quality?.minShare ?? 1;
    const result = estimate(
      ballots((v) => v.counted),
      q,
      bar,
    );
    const independent = estimate(
      ballots((v) => v.sameFamily === "none"),
      q,
      bar,
    );
    const side = (key: Id) => {
      const model = models.find((m) => m.key === key);
      return { key, displayName: display(key), builds: model?.builds ?? standing([]) };
    };
    const arm = side(rule.arm),
      against = side(rule.against);
    const preferred = result.winner === "arm" ? arm : result.winner === "against" ? against : null;
    const rival = preferred === arm ? against : arm;
    // Passing less often than the rival can't be made up on style.
    const blocked =
      !!preferred && (preferred.builds.passShare ?? 0) < (rival.builds.passShare ?? 0);
    const winner = preferred && !blocked ? preferred.key : null;
    const early = result.confidence.coverage < 100;
    const met = q.compare.by === "model" ? !!winner : winner === rule.arm;
    const name = winner ? display(winner) : null;
    const state = early
      ? `Too early · ${name ? `leaning ${name}` : "no lean"}`
      : (name ?? "No clear winner");
    const votesFor = `${arm.displayName} ${result.arm.wins}, ${against.displayName} ${result.against.wins}, tie ${result.none}`;
    return {
      id: rule.id,
      text: rule.text,
      armKey: rule.arm,
      againstKey: rule.against,
      arm,
      against,
      winner,
      preferenceBlockedByChecks: blocked && preferred ? preferred.key : null,
      state,
      verdict: verdict(
        early ? "insufficient" : met ? "met" : "not_met",
        state,
        name && `Leaning ${name}`,
      ),
      votes: {
        arm: result.arm.wins,
        against: result.against.wins,
        tie: result.none,
        total: result.total,
        armInterval95: result.arm.interval95,
      },
      /** The same tally without judges from either builder's family. */
      unrelatedVotes: {
        arm: independent.arm.wins,
        against: independent.against.wins,
        tie: independent.none,
        total: independent.total,
      },
      progress: result.progress,
      confidence: result.confidence,
      rating: {
        id: rule.id,
        text: rule.text,
        detail: result.total
          ? `Votes: ${votesFor}.${blocked ? ` ${preferred?.displayName} passed the essential checks less often, so votes can't decide for it.` : ""}`
          : "No patch votes.",
        confidence: result.confidence,
        winner,
        result: early ? ("insufficient" as const) : met ? ("met" as const) : ("not_met" as const),
        leaning:
          result.total && early
            ? met
              ? ("toward_met" as const)
              : ("toward_not_met" as const)
            : undefined,
      },
      pairs: rows.map((r) => ({ ...r, votes: r.votes.map(({ key: _, ...v }) => v) })),
    };
  });

  const counted = new Set(
    found.groups.flatMap((g) => g.pairs.flatMap((p) => p.votes.map((v) => v.voteId))),
  );
  const links = new Set(entries.map(link));
  const mine = found.votes.filter((v) => links.has(v.unblind.A) || links.has(v.unblind.B));
  return {
    method: patchMethod,
    judgePolicy: q.judgePolicy,
    problem: found.problem,
    checks: standing(current),
    models,
    entries: entries.map((e) => ({ ...entryView(e), olderVersion: e.older })),
    matchups,
    judging: {
      cost: money(mine.map((v) => v.metrics)),
      wallMs: mine.reduce((n, v) => n + v.wallMs, 0),
      requests: mine.length,
      counted: counted.size,
      failed: mine.filter((v) => v.status !== "completed").length,
      /** Finished votes on another prompt, patch or pairing. Kept, never counted. */
      superseded: mine.filter((v) => v.status === "completed" && !counted.has(v.voteId)).length,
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
    model: modelView(e),
    patch:
      build?.patch.status === "saved"
        ? { files: build.patch.files, added: build.patch.added, removed: build.patch.removed }
        : null,
    cost: money([build?.metrics ?? e.trial.outcome.metrics]),
    wallMs: build?.wallMs ?? e.trial.outcome.wallMs,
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
  problemFor?: PairProblem,
): QuestionDetail & { builds?: BuildResults } {
  const q = detail.question;
  if (!isBuildQuestion(q, catalog.cases)) {
    return detail;
  }
  const builds = buildResults(q, runs, catalog, problemFor);
  const { matchups, checks, problem } = builds;
  const unusable = problem ?? (matchups.length ? null : "Build questions need preference rules.");
  const groups = matchups.map((m) => ({ ...m, rating: m.rating }));
  const decision =
    q.compare.by === "model" && groups.length
      ? modelDecision(groups)
      : { leader: null, winner: null };
  const early = !groups.length || groups.some((g) => g.rating.result === "insufficient");
  const best = q.compare.by === "model";
  const name = (key: Id) => builds.models.find((m) => m.key === key)?.displayName ?? key;
  const lean = decision.leader && name(decision.leader);
  const met = best ? !!decision.winner : groups.every((g) => g.rating.result === "met");
  const status = early ? ("insufficient" as const) : met ? ("met" as const) : ("not_met" as const);
  const state = early
    ? `Too early · ${lean ? `leaning ${lean}` : "no lean"}`
    : best
      ? decision.winner
        ? name(decision.winner)
        : "No clear winner"
      : met
        ? "Yes"
        : "No";
  const limiting = groups.length
    ? groups.reduce((a, b) => (a.confidence.value <= b.confidence.value ? a : b))
    : null;
  const pairs = matchups.flatMap((m) => m.pairs);
  const waiting = pairs.reduce(
    (n, p) => n + (p.status === "waiting" ? p.missingJudges.length : 0),
    0,
  );
  const refused = pairs.filter((p) => p.status === "refused").length;
  const short = matchups.filter((m) => m.pairs.length < m.progress.required).length;
  const gap = (text: string) => ({ text, estUsd: null, billing: "unknown" });
  const gaps = [
    ...(unusable ? [gap(unusable)] : []),
    ...(checks.unresolved
      ? [gap(`${checks.unresolved} of ${checks.total} builds have no usable check result.`)]
      : []),
    ...(waiting ? [gap(`${waiting} patch votes missing.`)] : []),
    ...(refused ? [gap(`${refused} pairs can't be judged as they are.`)] : []),
    ...(short ? [gap(`${short} of ${matchups.length} matchups need more passing builds.`)] : []),
  ];
  return {
    ...detail,
    builds,
    quality: null,
    // Review arms pool every version of a model; `builds.models` replaces them.
    arms: [],
    referencedReviews: builds.entries.length,
    assessments: undefined,
    olderVersions: [],
    versionNotes: [],
    comparisons: [],
    optionalGrades: undefined,
    status,
    state,
    verdict: verdict(status, state, lean && `Leaning ${lean}`),
    leaning: null,
    headline: checks.total
      ? `${checks.passed} of ${checks.total} builds passed the essential checks`
      : "No builds yet",
    missing: gaps.length ? gaps.map((g) => g.text).join("\n") : null,
    criteria: groups.map((g) => g.rating),
    confidence: {
      value: limiting?.confidence.value ?? 0,
      limitedBy: {
        criterionId: limiting?.id ?? q.settle.criteria[0].id,
        factor:
          limiting && limiting.confidence.stability <= limiting.confidence.coverage
            ? ("stability" as const)
            : ("coverage" as const),
      },
    },
    gaps,
  };
}

export function formatBuildResults(b: BuildResults) {
  const usd = (n: number | null) => (n === null ? "unknown" : `$${n.toFixed(4)}`);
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
    ...b.models.flatMap((m) =>
      m.olderVersions.map(
        (v) =>
          `- Older version, not counted: ${v.displayName}, ${v.builds.passed} of ${v.builds.total} builds passed`,
      ),
    ),
    ...b.entries
      .filter((e) => e.outcome !== "passed" && !e.olderVersion)
      .map((e) => `- ${e.id}: ${e.outcome} (${e.reasons.join(", ")})`),
    ...b.matchups.flatMap((m) => [
      `- ${m.arm.displayName} vs ${m.against.displayName}: ${m.state}. ${m.rating.detail}`,
      ...m.pairs.flatMap((p) => [
        ...(p.refused ? [`  - ${p.caseId}: not judged, ${p.refused.detail}`] : []),
        ...p.votes.map(
          (v) =>
            `  - ${p.caseId} · ${v.judge.displayName}${v.sameFamily === "none" ? "" : " (same family)"}: ${v.preferred === "none" ? "tie" : v.preferred === "arm" ? m.arm.displayName : m.against.displayName}. ${v.reason} [A = ${v.labels.A === "arm" ? m.arm.displayName : m.against.displayName}]`,
        ),
        ...p.votes.flatMap((v) =>
          v.unverifiedBugClaims.map(
            (c) => `  - Unverified claim by ${v.judge.displayName}: ${c.path}: ${c.claim}`,
          ),
        ),
      ]),
    ]),
    `Patch judging: ${b.judging.counted} counted, ${b.judging.superseded} superseded, ${b.judging.failed} failed, ${b.judging.unreadable} unreadable; ${usd(b.judging.cost.usd)}`,
  ];
}
