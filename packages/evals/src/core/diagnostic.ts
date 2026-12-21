import { rankingProjection } from "./assessments.ts";
import type { RunSnapshot } from "./audit.ts";
import { listwiseMatches } from "./listwise.ts";
import type { ListwiseHistory } from "./listwise.ts";
import { trialKey } from "./matrix.ts";
import { digest, eligiblePairVotes, link, pairKey } from "./pairs.ts";
import type { PairRecord } from "./pairs.ts";
import { diagnosticText } from "./redact.ts";
import { pairJudges } from "./quality.ts";
import type { Question } from "./question-schema.ts";
import type { Catalog, QuestionDetail } from "./questions.ts";
import { select } from "./questions.ts";
import { judgeKey } from "./votes.ts";
import { versionNames, versionOf } from "./versions.ts";

type History = ReadonlyArray<RunSnapshot & ListwiseHistory>;
export type Snapshot = {
  original: Question;
  all: Question;
  catalog: Catalog;
  runs: History;
};

function requireMatch<T>(ok: T): asserts ok {
  if (!ok) {
    throw Error("Incompatible diagnostic snapshot");
  }
}

// Each library labels old records by date itself.
const asSaved = (v: PairRecord) => digest({ ...v, inferred: undefined });

function reason(value: string) {
  return diagnosticText(value).replaceAll(/(?<![\w/:])\/[^\s"'<>`]+\/[^\s"'<>`]*/g, "[path]");
}

function work(q: Question, catalog: Catalog, runs: History) {
  const rows = select(q, runs, catalog);
  const reviews = new Map(rows.map((row) => [link(row), row]));
  requireMatch(rows.length === reviews.size && q.quality);
  const panels = [...new Set([q.quality.panel, ...[q.selector.panel].flat()])].map((key) => {
    const panel = catalog.panels.find((p) => p.id === key);
    requireMatch(panel);
    return [panel, catalog.references?.get(key)];
  });
  const identities = rows.map((row) => {
    const run = runs.find((r) => r.runId === row.run);
    const variant = run?.spec.variants.find((v) => v.id === row.trial.variantId);
    const current = catalog.variants.find((v) => v.id === row.trial.variantId);
    requireMatch(variant && current && digest(variant) === digest(current));
    requireMatch(row.trial.reviewDigest && catalog.cases.some((c) => c.id === row.task.id));
    const path = "artifacts/" + trialKey(row.trial);
    const outcome = row.trial.outcome;
    requireMatch(
      outcome.status === "completed" &&
        outcome.outputPath === path + ".output" &&
        (!outcome.diffPath || outcome.diffPath === path + ".diff"),
    );
    return digest([
      link(row),
      row.task,
      variant,
      row.trial.reviewDigest,
      row.trial.createdAt,
      outcome.sessionId,
    ]);
  });
  return { rows, reviews, key: digest([panels, identities.sort()]) };
}

function counts(
  relations: ReadonlyArray<{ officialVote?: number; listwise?: { agrees: boolean } }>,
) {
  const reused = relations.filter((r) => r.officialVote !== undefined).length;
  return {
    extra: relations.length - reused,
    reused,
    matched: relations.filter((r) => r.listwise).length,
    agreed: relations.filter((r) => r.listwise?.agrees).length,
  };
}

export function diagnosticAssessments(
  detail: QuestionDetail,
  catalog: Catalog,
  runs: History,
  snapshot: Snapshot,
) {
  const { question: q, quality } = detail;
  const { all, original } = snapshot;
  requireMatch(quality && q.quality && !q.references && q.judgePolicy === "cross-family");
  requireMatch(digest(q) === digest(original) && all.judgePolicy === "all");
  const { id, title, body, decision, judgePolicy } = all;
  requireMatch(digest(all) === digest({ ...q, id, title, body, decision, judgePolicy }));
  const live = work(q, catalog, runs);
  const saved = work(all, snapshot.catalog, snapshot.runs);
  requireMatch(live.key === saved.key);
  const panel = catalog.panels.find((p) => p.id === q.quality?.panel);
  requireMatch(panel);
  const reference = catalog.references?.get(panel.id) ?? "";
  const { matches, supported, corrupt } = listwiseMatches(
    all,
    saved.rows,
    snapshot.catalog,
    snapshot.runs,
  );
  requireMatch(supported && !corrupt);
  const ballots = snapshot.runs.flatMap((r) => r.pairs ?? []);
  const current = runs.flatMap((r) => r.pairs ?? []);
  const official = Map.groupBy(current, (v) => v.voteId);
  const ranked = snapshot.runs
    .flatMap((r) => r.listwise ?? [])
    .filter((r) => r.status === "completed");
  requireMatch(new Set(ballots.map((v) => v.voteId)).size === ballots.length);
  requireMatch(new Set(ranked.map((r) => r.requestId)).size === ranked.length);
  requireMatch(new Set(ranked.map(pairKey)).size === ranked.length);
  const rankings = rankingProjection(quality.groups);
  let asOf = 0;
  const items = quality.groups.flatMap((g, group) =>
    g.pairs.flatMap((p, pair) => {
      const left = live.reviews.get(p.left);
      const right = live.reviews.get(p.right);
      requireMatch(left && right);
      const judges = pairJudges(q, panel, [left.model, right.model]);
      // Check before latest-vote selection: two responses for a slot are ambiguous here.
      const active = eligiblePairVotes({ left, right }, judges, panel.id, reference, current);
      requireMatch(active.length === p.votes.length);
      const votes = eligiblePairVotes({ left, right }, panel.judges, panel.id, reference, ballots);
      const seats = votes.map((v) => digest([judgeKey(v.judge), v.draw]));
      requireMatch(new Set(seats).size === seats.length);
      requireMatch(p.votes.every((v) => votes.some((b) => b.voteId === v.voteId)));
      return votes.flatMap((v) => {
        const key = judgeKey(v.judge);
        const reused = judges.some((j) => judgeKey(j) === key);
        const match = matches.get(v.voteId);
        requireMatch(match && v.panel === panel.id);
        const officialVote = p.votes.findIndex((b) => b.voteId === v.voteId);
        const prior = official.get(v.voteId);
        if (reused) {
          requireMatch(
            officialVote >= 0 && prior?.length === 1 && asSaved(prior[0]) === asSaved(v),
          );
        } else {
          requireMatch(!prior);
        }
        if (reused && match.status !== "completed") {
          return [];
        }
        const a = v.unblind.A === p.left ? "arm" : "against";
        const preferred =
          v.result.preference === "none"
            ? "none"
            : v.unblind[v.result.preference] === p.left
              ? "arm"
              : "against";
        let listwise: ReturnType<typeof rankings.compare>;
        if (match.status === "completed") {
          const record = match.ranking;
          requireMatch(record.panel === panel.id);
          // A cross-family ranking already belongs to the ordinary assessments.
          const subjects = Object.values(record.unblind).map((k) => {
            const row = live.reviews.get(k);
            requireMatch(row);
            return row.model;
          });
          if (pairJudges(q, panel, subjects).some((j) => judgeKey(j) === key)) {
            return [];
          }
          listwise = rankings.compare(record, p, preferred);
          requireMatch(listwise);
          asOf = Math.max(asOf, record.createdAt);
        }
        if (!reused) {
          asOf = Math.max(asOf, v.createdAt);
        }
        const relation = {
          group,
          pair,
          draw: v.draw,
          preferred,
          a,
          listwise,
          ...(reused ? { officialVote } : { reason: reason(v.result.reasons) }),
        };
        return [{ key, model: v.judge.model, version: versionOf(v), relation }];
      });
    }),
  );
  const judges = [...Map.groupBy(items, (item) => item.key).values()].map((group) => {
    const relations = group.map((item) => item.relation);
    const names = versionNames(group);
    return { identity: names.label(group[0].model), ...counts(relations), relations };
  });
  const totals = counts(items.map((item) => item.relation));
  const results = rankings.project().map((r) => ({ ...r, reason: reason(r.reason) }));
  requireMatch(new Set(judges.map((j) => j.identity.model)).size === judges.length);
  requireMatch(
    totals.extra &&
      totals.matched === results.length * 3 &&
      asOf > 0 &&
      Number.isFinite(new Date(asOf).getTime()),
  );
  return { status: "ready" as const, asOf, ...totals, judges, rankings: results };
}

export type Diagnostic = ReturnType<typeof diagnosticAssessments> | { status: "unavailable" };
