import type { RunSnapshot } from "./audit.ts";
import { sha256 } from "./identity.ts";
import { listwiseMatches } from "./listwise.ts";
import type { ListwiseHistory, ListwiseRecord } from "./listwise.ts";
import { link } from "./pairs.ts";
import type { qualityEvidence } from "./quality.ts";
import type { Question } from "./question-schema.ts";
import type { Catalog, Row } from "./questions.ts";
import type { Judge } from "./types.ts";
import { judgeKey } from "./votes.ts";
import { versionNames } from "./versions.ts";
import type { Vote } from "./votes.ts";
import { trialKey } from "./matrix.ts";

type Groups = NonNullable<ReturnType<typeof qualityEvidence>>["groups"];
type Ballot = Groups[number]["pairs"][number]["votes"][number];
type Position = { group: number; pair: number; side: "arm" | "against" };
type Ranking = Extract<ListwiseRecord, { status: "completed" }>;

function compare(left: number, right: number, preferred: Ballot["preferred"]) {
  const choice = left === right ? "none" : left > right ? "arm" : "against";
  return { status: "completed", choice, agrees: preferred === choice };
}

function summary(results: Array<{ status: string; choice?: string; agrees?: boolean }>) {
  const matched = results.filter((r) => r.status === "completed");
  const unavailable = Map.groupBy(
    results.filter((r) => r.status !== "completed"),
    (r) => r.status,
  );
  return {
    matched: matched.length,
    agreed: matched.filter((r) => r.agrees).length,
    ties: matched.filter((r) => r.choice === "none").length,
    unavailable: Object.fromEntries(
      [...unavailable].map(([status, rows]) => [status, rows.length]),
    ),
  };
}

function projectRanking(record: Ranking, positions: Map<string, Position>) {
  const tiers = record.result.tiers.map((tier) =>
    tier.map((label) => ({ label, ...positions.get(record.unblind[label]) })),
  );
  const { reportedCost, estimatedCost, partial } = record.metrics;
  const cost = reportedCost + estimatedCost;
  return {
    tiers,
    reason: record.result.reason,
    wallMs: record.wallMs,
    costUsd: partial && !cost ? null : cost,
    partial,
  };
}

export function rankingProjection(groups: Groups) {
  const positions = new Map<string, Position>();
  groups.forEach((g, group) =>
    g.pairs.forEach((p, pair) => {
      positions.set(p.left, { group, pair, side: "arm" });
      positions.set(p.right, { group, pair, side: "against" });
    }),
  );
  const rankings = new Map<string, { record: Ranking; index: number }>();
  function relation(
    record: Ranking,
    p: { left: string; right: string },
    preferred: Ballot["preferred"],
  ) {
    const place = (key: string) =>
      record.result.tiers.findIndex((tier) => tier.some((label) => record.unblind[label] === key));
    const left = place(p.left),
      right = place(p.right);
    if (left < 0 || right < 0 || !Object.values(record.unblind).every((k) => positions.has(k))) {
      return;
    }
    const saved = rankings.get(record.requestId);
    if (saved && saved.record !== record) {
      return;
    }
    const ranking = saved?.index ?? rankings.size;
    rankings.set(record.requestId, { record, index: ranking });
    // Earlier tiers rank higher. A shared place is a tie, including at the bottom.
    return { ranking, ...compare(right, left, preferred) };
  }
  return {
    compare: relation,
    project: () => [...rankings.values()].map(({ record }) => projectRanking(record, positions)),
  };
}

export function supportingAssessments(
  q: Question,
  groups: Groups,
  rows: Array<Row>,
  catalog: Catalog,
  runs: ReadonlyArray<RunSnapshot & ListwiseHistory>,
  slots: Array<Judge>,
) {
  if (!groups.some((g) => g.total)) {
    return undefined;
  }
  const { matches, supported } = listwiseMatches(q, rows, catalog, runs);
  const pairReference = sha256((q.quality && catalog.references?.get(q.quality.panel)) ?? "");
  const reviews = new Map(rows.map((row) => [link(row), row]));
  const history = new Map(runs.map((run) => [run.runId, run]));
  const projection = rankingProjection(groups);
  const ballots = groups.flatMap((g, group) =>
    g.pairs.flatMap((p, pair) => {
      return p.votes.map((v, vote) => ({ group, pair, vote, p, v }));
    }),
  );
  const byId = Map.groupBy(ballots, ({ v }) => v.voteId);
  const scores = new Map<Vote, number>();

  function scoreSide(key: string, ballot: Ballot, selected?: Vote) {
    const row = reviews.get(key);
    const run = row && history.get(row.run);
    if (!row || !run) {
      return { status: "missing" };
    }
    if (selected && row.trial.reviewDigest) {
      const index = scores.get(selected) ?? scores.size;
      scores.set(selected, index);
      return { index, value: selected.score.score };
    }
    const same = (g: { judge: Judge; draw: number }) =>
      judgeKey(g.judge) === judgeKey(ballot.judge) && g.draw === ballot.draw;
    if (!slots.some((j) => judgeKey(j) === judgeKey(ballot.judge))) {
      return { status: "ineligible" };
    }
    const trial = trialKey(row.trial);
    const prior = run.grades.filter((g) => same(g) && g.scores.some((s) => s.trialKey === trial));
    if (prior.some((g) => g.metrics?.toolCalls)) {
      return { status: "ineligible" };
    }
    if (
      prior.some((g) =>
        g.scores.some(
          (s) =>
            s.trialKey === trial &&
            (s.score < 0 || s.score > 10 || !Object.values(g.unblind).includes(trial)),
        ),
      ) ||
      run.attempts?.some(
        (a) => same(a) && a.status === "invalid" && Object.values(a.unblind).includes(trial),
      )
    ) {
      return { status: "invalid" };
    }
    if (row.votes.some(({ grade }) => same(grade) && grade.processRef !== pairReference)) {
      return { status: "process_mismatch" };
    }
    return { status: prior.length ? "stale" : "missing" };
  }

  function relation({ group, pair, vote, p, v }: (typeof ballots)[number]) {
    const match = byId.get(v.voteId)?.length === 1 ? matches.get(v.voteId) : undefined;
    const base = { group, pair, vote, draw: v.draw, preferred: v.preferred };
    function scoreComparison() {
      if (!match) {
        return { status: "invalid" };
      }
      const left = scoreSide(p.left, v, match.leftScore);
      const right = scoreSide(p.right, v, match.rightScore);
      const indexes = { arm: left.index, against: right.index };
      if (left.value !== undefined && right.value !== undefined) {
        return { ...indexes, ...compare(left.value, right.value, v.preferred) };
      }
      const reasons = new Set([left.status, right.status]);
      const status =
        ["invalid", "ineligible", "stale", "process_mismatch"].find((r) => reasons.has(r)) ??
        "missing";
      return { ...indexes, status };
    }
    function rankingComparison() {
      if (!supported) {
        return undefined;
      }
      if (match?.status !== "completed") {
        return { status: match?.status ?? "corrupt" };
      }
      return projection.compare(match.ranking, p, v.preferred) ?? { status: "corrupt" };
    }
    return { ...base, score: scoreComparison(), listwise: rankingComparison() };
  }
  function counts(relations: Array<ReturnType<typeof relation>>) {
    return {
      total: relations.length,
      score: summary(relations.map((r) => r.score)),
      listwise: supported ? summary(relations.flatMap((r) => r.listwise ?? [])) : undefined,
    };
  }
  const judges = [...Map.groupBy(ballots, ({ v }) => judgeKey(v.judge)).values()].map((items) => {
    const relations = items.map(relation);
    const { model } = items[0].v.judge;
    const names = versionNames(items.map(({ v }) => ({ model, version: v.version })));
    return { identity: names.label(model), ...counts(relations), relations };
  });
  return {
    ...counts(judges.flatMap((j) => j.relations)),
    judges,
    scores: [...scores.keys()].map(({ score }) => ({ value: score.score, reason: score.reason })),
    rankings: projection.project(),
  };
}
