import { sha256 } from "./identity.ts";
import { byJudge, judgeKey } from "./votes.ts";
import { link } from "./pairs.ts";
import { caughtDefects } from "./effort.ts";
import type { Judge } from "./types.ts";
import type { pairJudging } from "./costs.ts";
import { subjectCosts } from "./costs.ts";
import { versionNames, versionOf } from "./versions.ts";
import type { Row } from "./questions.ts";
import type { Question } from "./question-schema.ts";
import type { qualityEvidence } from "./quality.ts";

type Rating = {
  result: string;
  leaning?: string | null;
};

export function answer({ result, leaning }: Rating, yes = "yes", no = "no") {
  if (result === "met") {
    return "Yes";
  }
  if (result === "not_met") {
    return "No";
  }
  const direction = leaning === "toward_met" ? yes : leaning === "toward_not_met" ? no : null;
  return `Too early · ${direction ? `leaning ${direction}` : "no lean"}`;
}

export function verdict(
  result: "met" | "not_met" | "mixed" | "insufficient",
  state: string,
  direction: string | null = null,
): { result: typeof result; status: string; lean: string | null } {
  return result === "insufficient"
    ? { result, status: "Too early", lean: direction ?? "No lean" }
    : { result, status: state, lean: null };
}

function measureRow(
  label: string,
  unit: string,
  definition: string,
  value: number | null,
  n: number,
  denominator: string,
  reason: string,
  partial = false,
  billing?: string,
) {
  return {
    label,
    unit,
    definition,
    value,
    n,
    denominator,
    partial,
    billing,
    unavailable: value === null ? reason : null,
  };
}

export function measureRows(
  m: ReturnType<typeof measures>,
  judging: Omit<ReturnType<typeof pairJudging>, "judgeNotes">,
  alarms: number | null,
  count: number,
  ordinary: { value: number | null; n: number } | null,
) {
  const allocation = ordinary
    ? "Each request is divided among its scores, then summed per review."
    : "Half of each pair’s judging is allocated to each review.";
  return [
    ordinary
      ? measureRow(
          "Bugs caught",
          "percent",
          "Share of judge calls finding a known defect. Repeat draws are averaged per judge, review and defect.",
          ordinary.value,
          ordinary.n,
          "defect calls",
          "No scored defect reviews",
        )
      : measureRow(
          "Majority recall",
          "percent",
          "Mean share of known bugs caught by judge majority per scored defect review.",
          m.defectRecall,
          m.defectReviews,
          "defect reviews",
          "No scored defect reviews",
        ),
    !ordinary
      ? measureRow(
          "False alarms",
          "count",
          "Meaningful or critical false alarms unique to this side, averaged across judges then pairs.",
          alarms,
          count,
          "judged pairs",
          "No judged pairs",
        )
      : measureRow(
          "False alarms",
          "count",
          "Important false alarms per clean review and judge, averaging repeat draws first.",
          alarms,
          count,
          "clean grades",
          "No clean reviews with alarm grades",
        ),
    measureRow(
      "Length",
      "characters",
      "Mean review length in Unicode characters.",
      m.characters,
      m.lengths,
      "reviews",
      "No captured reviews",
    ),
    measureRow(
      "Review time",
      "ms",
      "Mean elapsed time per review.",
      m.wallMs,
      m.n,
      "reviews",
      "No timed reviews",
    ),
    measureRow(
      "Review cost",
      "USD",
      "Mean reviewer cost. Judging is separate.",
      m.cost,
      m.n,
      "reviews",
      "No recorded price",
      m.partial,
      m.billing,
    ),
    measureRow(
      "Judging time",
      "ms",
      "Mean allocated judge time. " + allocation,
      judging.judgeTimePerTrial,
      judging.judgeTimeReviews,
      "reviews",
      "No timed judging",
      judging.judgeTimePartial,
    ),
    measureRow(
      "Judging cost",
      "USD",
      "Mean allocated judge cost. " + allocation,
      judging.judgeCostPerTrial,
      judging.judgeCostReviews,
      "reviews",
      "No recorded judging price",
      judging.judgePartial,
      judging.judgeBilling,
    ),
  ];
}

function average(values: Array<number>) {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

export function measures(rows: Array<Row>) {
  const { cost, costPerTrial } = subjectCosts(rows.map((r) => r.trial));
  const defects = rows.flatMap((r) => {
    const known = r.task.expect;
    if (known?.kind !== "defects" || !known.defects.length) {
      return [];
    }
    const found = caughtDefects([r]).get(r.task.id);
    return found ? [found.size / known.defects.length] : [];
  });
  const lengths = rows.flatMap((r) => (r.characters === undefined ? [] : [r.characters]));
  return {
    n: rows.length,
    defectRecall: average(defects),
    defectReviews: defects.length,
    characters: average(lengths),
    lengths: lengths.length,
    cost: costPerTrial,
    billing: cost.billing,
    partial: cost.partial,
    wallMs: average(rows.map((r) => r.trial.outcome.wallMs)),
  };
}

const reviewNames = (rows: Array<Row>) =>
  versionNames(rows.map((r) => ({ model: r.model, version: versionOf(r.trial) })));
export function scoresByJudge(rows: Array<Row>, slots: Array<Judge>, reviews: Array<Row>) {
  const names = reviewNames(reviews);
  const judges = versionNames(
    rows.flatMap((r) =>
      r.votes.map(({ grade }) => ({ model: grade.judge.model, version: versionOf(grade) })),
    ),
  );
  const subjects = new Map(reviews.map((r) => [link(r), r.model]));
  const scores = rows.flatMap((r) =>
    byJudge(r.votes).map(({ key, group, score }) => ({
      key,
      caseId: r.task.id,
      model: names.name(subjects.get(link(r)) ?? r.model),
      score,
      reasons: group.map((v) => v.score.reason),
    })),
  );
  return slots.map((judge) => {
    const grades = scores.filter((v) => v.key === judgeKey(judge));
    return {
      id: sha256(judgeKey(judge)),
      displayName: judges.name(judge.model),
      identity: judges.label(judge.model),
      score: average(grades.map((g) => g.score)),
      grades: grades.map(({ caseId, model, score, reasons }) => ({
        caseId,
        model,
        score,
        reasons,
      })),
    };
  });
}

type Quality = NonNullable<ReturnType<typeof qualityEvidence>>;
type Pairs = Quality["groups"][number]["pairs"];

export function votesByJudge(pairs: Pairs) {
  const ballots = pairs.flatMap(({ votes }) =>
    votes.map((vote) => {
      const key = judgeKey(vote.judge);
      const peers = votes.filter((v) => judgeKey(v.judge) !== key && v.draw === vote.draw);
      const majority = [...Map.groupBy(peers, (v) => v.preferred)].find(
        ([, group]) => group.length * 2 > peers.length,
      )?.[0];
      return { key, vote, majority };
    }),
  );
  return [...Map.groupBy(ballots, (b) => b.key).values()].map((group) => {
    const { model } = group[0].vote.judge;
    const names = versionNames(group.map((b) => ({ model, version: b.vote.version })));
    const comparable = group.filter((b) => b.majority !== undefined);
    const count = (side: string) => group.filter((b) => b.vote.preferred === side).length;
    return {
      id: sha256(group[0].key),
      displayName: names.name(model),
      identity: names.label(model),
      choices: group.map((b) => b.vote.preferred),
      arm: count("arm"),
      against: count("against"),
      ties: count("none"),
      agreements: comparable.filter((b) => b.vote.preferred === b.majority).length,
      comparable: comparable.length,
      voteIds: group.map((b) => b.vote.voteId),
    };
  });
}
const failedBar = "Didn't meet the improvement bar";
export function preferenceReport(
  q: Question,
  quality: Quality,
  rows: Array<Row>,
  display: (key: string) => string,
  modelFor: (key: string) => string | null,
) {
  const best = q.compare.by === "model";
  const skill = q.compare.by === "skill";
  const reviews = new Map(rows.map((r) => [link(r), r]));
  const names = reviewNames(rows);
  const groups = quality.groups.map((g) => {
    const side = (key: string, position: "left" | "right") => {
      const items = g.pairs.map((p) => {
        const item = reviews.get(p[position]);
        if (!item) {
          throw Error("Missing review in paired evidence");
        }
        return item;
      });
      const alarms = g.pairs.flatMap((p) => {
        const counts = p.votes.map(
          (v) =>
            v.differences.filter(
              (d) =>
                d.side === (position === "left" ? "arm" : "against") &&
                d.falseAlarm &&
                (d.importance === "meaningful" || d.importance === "critical"),
            ).length,
        );
        return average(counts) ?? [];
      });
      const name = display(key);
      const label = skill
        ? key === "none"
          ? "No skill"
          : key === "new"
            ? "Skill"
            : key
        : best
          ? name
          : (name.split(" · ")[1] ?? name);
      const identity = names.label(items[0]?.model ?? (skill ? g.model : null) ?? modelFor(key));
      const metrics = measures(items);
      const mean = average(alarms);
      return {
        label,
        identity,
        ...metrics,
        alarms: mean,
        judgedPairs: alarms.length,
        measureRows: measureRows(metrics, g.judging, mean, alarms.length, null),
      };
    };
    const arm = side(g.armKey, "left");
    const against = side(g.againstKey, "right");
    const name = skill && g.model ? names.name(g.model) : display(g.armKey);
    const title = best
      ? `${arm.label} vs ${against.label}`
      : skill
        ? name
        : `${name} vs ${against.label}`;
    // Not clearing the challenger bar does not imply a preference for the baseline.
    const lean =
      g.winner === g.armKey ? arm.label : g.winner === g.againstKey ? against.label : null;
    const state =
      g.rating.result === "insufficient"
        ? `Too early · ${lean ? `leaning ${lean}` : "no lean"}`
        : best
          ? (lean ?? "No clear winner")
          : g.rating.result === "not_met"
            ? failedBar
            : answer(g.rating);
    return {
      ...g,
      title,
      state,
      verdict: verdict(g.rating.result, state, lean && `Leaning ${lean}`),
      partialPairs: g.pairs.some((p) => !p.complete),
      byJudge: votesByJudge(g.pairs),
      arm: { ...g.arm, ...arm },
      against: { ...g.against, ...against },
    };
  });
  const early = groups.filter((g) => g.rating.result === "insufficient").length;
  const required = q.settle.minCases * q.settle.minReps;
  const counts = groups.map((g) => g.progress.completed);
  const range =
    Math.min(...counts) === Math.max(...counts)
      ? `${counts[0]}`
      : `${Math.min(...counts)}–${Math.max(...counts)}`;
  const missing = early ? `${range} of ${required} required pairs fully judged per matchup.` : null;
  const qualityReport = { ...quality, groups };
  if (best) {
    const leader = quality.leader;
    const state = quality.winner
      ? display(quality.winner)
      : early
        ? `Too early · ${leader ? `leaning ${display(leader)}` : "no lean"}`
        : "No clear winner";
    const headline = leader
      ? `${display(leader)} clears the bar against each rival`
      : groups.some((g) => g.total)
        ? "No model clears the bar against every rival"
        : "No judge votes yet";
    const result = quality.winner ? "met" : early ? "insufficient" : "not_met";
    return {
      quality: qualityReport,
      state,
      headline,
      missing,
      verdict: verdict(result, state, leader && `Leaning ${display(leader)}`),
    };
  }
  const yes = groups.filter((g) => g.rating.result === "met").length;
  const no = groups.length - yes - early;
  const settled = [
    [yes, "Yes"],
    [no, failedBar],
    [early, "Too early"],
  ].filter(([n]) => n);
  const unanimous = groups.every((g) => g.state === groups[0].state);
  const state = unanimous
    ? groups[0].state
    : early === groups.length
      ? "Too early · varies by model"
      : settled.map(([n, label]) => `${label}: ${n}`).join(" · ");
  const strongest = groups.reduce((a, b) => {
    if (Boolean(a.winner) !== Boolean(b.winner)) {
      return a.winner ? a : b;
    }
    return a.total >= b.total ? a : b;
  });
  const side =
    strongest.rating.result === "not_met"
      ? strongest.arm
      : strongest.winner === strongest.againstKey
        ? strongest.against
        : strongest.arm;
  const model = skill ? strongest.title : strongest.title.split(" · ")[0];
  const headline = strongest.total
    ? `${model} · ${side.label}: ${side.wins} of ${strongest.total} votes${strongest.rating.result === "not_met" && side.seriousFalseAlarms ? " · vetoed by meaningful or critical false alarms" : ""}`
    : "No judge votes yet";
  const overall = unanimous
    ? groups[0].verdict
    : early === groups.length
      ? verdict("insufficient", state, "Varies by model")
      : verdict("mixed", state);
  return { state, headline, missing, quality: qualityReport, verdict: overall };
}
