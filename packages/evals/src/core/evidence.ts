import { questionVotes } from "./audit.ts";
import type { RunSnapshot } from "./audit.ts";
import { answerKeyVersion, promptVersion } from "./blind.ts";
import { caseRevision, packetDigest } from "./identity.ts";
import { digest, link, pairVersion } from "./pairs.ts";
import { matchups } from "./quality.ts";
import type { Question } from "./question-schema.ts";
import { eligibleJudge, select, reviewDigests } from "./questions.ts";
import type { QuestionDetail, Row } from "./questions.ts";
import type { Case, Id, Panel, GradePlan } from "./types.ts";
import { judgeKey, exclusion } from "./votes.ts";

export type Rules = {
  questions: Array<Question>;
  panels: Array<Panel>;
  processes: Map<Id, string>;
};
type Kind = "review" | "ordinary" | "pair";
type Reason = "case" | "answer-key" | "prompt" | "process" | "packet" | "roster" | "selector";
type Loss = { kind: Kind; record: string; question: Id; reason: Reason; definition: string };
type Outcome =
  | Reason
  | "eligible"
  | "unknown"
  | "superseded"
  | "judge-used-tools"
  | "not-completed";
type Counts = Partial<Record<Outcome, number>>;

function scope(q: Question) {
  return [q.selector, q.compare, q.judgePolicy, q.quality, q.settle.criteria, q.references];
}
function reviewId(r: Row) {
  return digest([link(r), caseRevision(r.task)]);
}
function slot(kind: Kind, keys: Array<string>, plan: GradePlan) {
  return digest([kind, keys.sort(), judgeKey(plan.judge), plan.draw]);
}

// Reconstruct the candidate slots from frozen run cases. Current definitions are
// checked separately so changing a prompt cannot hide the affected candidates.
function candidates(q: Question, rules: Rules, runs: Array<RunSnapshot>, tasks: Array<Case>) {
  const panels = rules.panels.filter((p) => [q.selector.panel].flat().includes(p.id));
  const catalog = {
    cases: [],
    variants: [],
    panels: rules.panels,
    references: new Map(rules.panels.map((p) => [p.id, ""] as const)),
  };
  const rows = select(q, runs, catalog)
    .map((row) => {
      const task = tasks.find((t) => t.id === row.task.id);
      return task
        ? { ...row, task: { ...row.task, rubric: task.rubric, expect: task.expect } }
        : row;
    })
    .filter(
      (row) => !q.references || q.references.some((ref) => ref.run + "/" + ref.trial === link(row)),
    );
  const reviews = new Map(rows.map((row) => [link(row), row]));
  const pairs = new Map<string, Id>();
  const records = runs.flatMap((r) => r.pairs ?? []);
  for (const group of matchups(q, rows, catalog, records)) {
    for (const { pair, judges } of group.pairs) {
      for (const judge of judges) {
        pairs.set(
          digest([[link(pair.left), link(pair.right)].sort(), judgeKey(judge)]),
          group.panel.id,
        );
      }
    }
  }
  return { reviews, panels, pairs };
}

function add(bucket: Counts, outcome: Outcome) {
  bucket[outcome] = (bucket[outcome] ?? 0) + 1;
}
function inventory(runs: Array<RunSnapshot>) {
  const outcomes = new Map<string, { kind: Kind; outcome: Outcome }>();
  function mark(kind: Kind, record: string, outcome: Outcome) {
    const key = kind + ":" + record;
    const previous = outcomes.get(key);
    if (
      !previous ||
      previous.outcome === "unknown" ||
      outcome === "eligible" ||
      (previous.outcome === "superseded" && outcome !== "unknown")
    ) {
      outcomes.set(key, { kind, outcome });
    }
  }
  const pairs = runs.flatMap((r) => r.pairs ?? []);
  const times = new Map<string, number>();
  const slots = new Map<string, string>();
  const gradeRecords: Array<Array<string>> = [];
  for (const run of runs) {
    for (const trial of run.trials) {
      if (trial.outcome.status !== "completed") {
        continue;
      }
      const task = run.spec.cases.find((c) => c.id === trial.caseId);
      if (task) {
        mark("review", digest([link({ run: run.runId, trial }), caseRevision(task)]), "unknown");
      }
    }
    for (const g of run.grades) {
      gradeRecords.push(g.scores.map((s) => s.voteId));
      for (const score of g.scores) {
        mark("ordinary", score.voteId, g.metrics?.toolCalls ? "judge-used-tools" : "unknown");
        times.set(score.voteId, g.createdAt ?? 0);
        slots.set(score.voteId, slot("ordinary", [run.runId + "/" + score.trialKey], g));
      }
    }
  }
  for (const v of pairs) {
    mark(
      "pair",
      v.voteId,
      v.status !== "completed"
        ? "not-completed"
        : v.metrics.toolCalls
          ? "judge-used-tools"
          : "unknown",
    );
    times.set(v.voteId, v.createdAt);
    slots.set(v.voteId, slot("pair", Object.values(v.unblind), v));
  }
  const latest = new Map<string, number>();
  for (const [id, key] of slots) {
    const status = outcomes.get("pair:" + id) ?? outcomes.get("ordinary:" + id);
    if (status?.outcome === "unknown") {
      latest.set(key, Math.max(latest.get(key) ?? 0, times.get(id) ?? 0));
    }
  }
  function summarize() {
    type Summary = { review: Counts; ordinary: Counts; pair: Counts; grades: Counts };
    const counts: Summary = { review: {}, ordinary: {}, pair: {}, grades: {} };
    for (const { kind, outcome } of outcomes.values()) {
      add(counts[kind], outcome);
    }
    for (const ids of gradeRecords) {
      const reasons = ids.map((v) => outcomes.get("ordinary:" + v)?.outcome ?? "unknown");
      add(
        counts.grades,
        reasons.includes("eligible")
          ? "eligible"
          : (reasons.find((r) => r !== "unknown") ?? reasons[0] ?? "not-completed"),
      );
    }
    return counts;
  }
  return { mark, pairs, times, slots, latest, summarize };
}

function definitionMismatch(
  kind: "ordinary" | "pair",
  g: GradePlan,
  task: Case,
  panels: Array<Id>,
  reviews: Map<string, string>,
  rules: Rules,
): Pick<Loss, "reason" | "definition"> | null {
  const refs = panels.map((p) => rules.processes.get(p));
  const processRef = refs.find((v) => v === g.processRef) ?? refs[0];
  if (!processRef) {
    throw Error("Missing process digest");
  }
  const version = {
    answerKeyVersion: answerKeyVersion(task.expect),
    promptVersion: kind === "pair" ? pairVersion(task) : promptVersion(task.rubric),
    processRef,
  };
  const target = {
    ...version,
    judge: g.judge,
    packetDigest: packetDigest(task, g.unblind, reviews, version),
  };
  const reason = exclusion({ ...g, status: "completed" }, target);
  if (
    reason === "answer-key" ||
    reason === "process" ||
    reason === "prompt" ||
    reason === "packet"
  ) {
    return {
      reason,
      definition:
        reason === "answer-key"
          ? version.answerKeyVersion
          : reason === "process"
            ? version.processRef
            : reason === "prompt"
              ? version.promptVersion
              : target.packetDigest,
    };
  }
  return null;
}

export function deriveEvidence(
  runs: Array<RunSnapshot>,
  details: Array<QuestionDetail>,
  cases: Map<Id, Array<Case>>,
  current: Rules,
  history: Array<{ rules: Rules; until: number }>,
) {
  const losses = new Map<string, Loss>();
  const { mark, pairs, times, slots, latest, summarize } = inventory(runs);
  const byQuestion = new Map(details.map((d) => [d.question.id, d]));
  const snapshots = [{ rules: current, until: Infinity }, ...history];
  for (const { rules, until } of snapshots) {
    for (const q of rules.questions) {
      const actual = byQuestion.get(q.id);
      const live = actual
        ? questionVotes([actual])
        : { ordinary: new Set<string>(), pairs: new Set<string>() };
      const active = new Set(actual?.evidence.map((r) => r.runId + "/" + r.trial));
      const winners = new Map(
        [...live.ordinary, ...live.pairs].map((v) => [slots.get(v), times.get(v) ?? 0]),
      );
      const now = current.questions.find((row) => row.id === q.id);

      const before = rules !== current;
      const selectorChanged = !now || digest(scope(q)) !== digest(scope(now));
      const tasks = cases.get(q.selector.eval) ?? [];
      const selected = candidates(q, rules, runs, tasks);
      function lost(kind: Kind, record: string, reason: Reason, definition: string) {
        const event = { kind, record, question: q.id, reason, definition };
        const key = [kind, record, q.id].join(":");
        if (!losses.has(key)) {
          losses.set(key, event);
          mark(kind, record, reason);
        }
      }
      for (const row of selected.reviews.values()) {
        if ((row.trial.createdAt ?? 0) > until) {
          continue;
        }
        const record = reviewId(row);
        if (active.has(link(row))) {
          mark("review", record, "eligible");
          continue;
        }
        const task = tasks.find((c) => c.id === row.task.id);
        if (task && caseRevision(task) !== caseRevision(row.task)) {
          lost("review", record, "case", caseRevision(task));
        } else if (before && selectorChanged) {
          lost("review", record, "selector", digest(now ? scope(now) : null));
        }
      }
      function vote(
        kind: "ordinary" | "pair",
        record: string,
        g: GradePlan,
        row: Row,
        panels: Array<Id>,
        reviews: Map<string, string>,
      ) {
        const time = times.get(record) ?? 0;
        if (time > until || !panels.length) {
          return;
        }
        if ((kind === "pair" ? live.pairs : live.ordinary).has(record)) {
          mark(kind, record, "eligible");
          return;
        }
        const key = slots.get(record);
        if (!key) {
          throw Error("Missing vote slot");
        }
        if ((winners.get(key) ?? -1) >= time || (latest.get(key) ?? 0) > time) {
          mark(kind, record, "superseded");
          return;
        }
        const mismatch = definitionMismatch(kind, g, row.task, panels, reviews, rules);
        const task = tasks.find((c) => c.id === row.task.id);
        if (mismatch) {
          lost(kind, record, mismatch.reason, mismatch.definition);
        } else if (task && caseRevision(task) !== caseRevision(row.task)) {
          lost(kind, record, "case", caseRevision(task));
        } else if (before) {
          const roster = current.panels.filter((p) => panels.includes(p.id));
          const removed = !roster.some((p) =>
            p.judges.some((j) => judgeKey(j) === judgeKey(g.judge)),
          );
          if (removed) {
            lost(kind, record, "roster", digest(roster));
          } else if (selectorChanged) {
            lost(kind, record, "selector", digest(now ? scope(now) : null));
          }
        }
      }
      for (const run of runs) {
        const reviews = reviewDigests(run.trials);
        for (const g of run.grades) {
          if (g.status !== "completed" || g.metrics?.toolCalls) {
            continue;
          }
          for (const score of g.scores) {
            const row = selected.reviews.get(run.runId + "/" + score.trialKey);
            if (!row || !eligibleJudge(q, row.model, g.judge.model)) {
              continue;
            }
            vote(
              "ordinary",
              score.voteId,
              g,
              row,
              selected.panels
                .filter((p) => p.judges.some((j) => judgeKey(j) === judgeKey(g.judge)))
                .map((p) => p.id),
              reviews,
            );
          }
        }
      }
      for (const g of pairs) {
        if (g.status !== "completed" || g.metrics.toolCalls) {
          continue;
        }
        const keys = Object.values(g.unblind).sort();
        const panel = selected.pairs.get(digest([keys, judgeKey(g.judge)]));
        const row = selected.reviews.get(keys[0]);
        if (!row || !panel) {
          continue;
        }
        const reviews = new Map(
          keys.flatMap((k) => {
            const d = selected.reviews.get(k)?.trial.reviewDigest;
            return d ? [[k, d] as const] : [];
          }),
        );
        vote("pair", g.voteId, g, row, [panel], reviews);
      }
    }
  }
  return { counts: summarize(), losses: [...losses.values()] };
}
