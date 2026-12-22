import type { RunSnapshot } from "./audit.ts";
import type { GradeRecord, ModelUsage, SessionTreeMetrics, Trial } from "./types.ts";
import type { SavedSession } from "./lens-sessions.ts";
import { trialKey } from "./matrix.ts";

type Share = { metrics?: SessionTreeMetrics | null; fraction: number };
type ModelCost = { model: string; billing: ModelUsage["billing"]; usd: number | null };

/** Said once wherever such a cost is reported. */
export const cacheNote =
  "Claude Code's cache writes are priced for an hour; the record doesn't say how long they were kept.";
/** Why a cost isn't whole, for someone who doesn't know the runner. */
function explain(reason: string) {
  if (reason === "Interrupted request") {
    return "A session was cut off, so its last request isn't included.";
  }
  if (reason === "The runner was killed") {
    return "A run was killed, so nobody knows its full cost.";
  }
  if (reason.startsWith("Missing usage") || reason === "Session history unavailable") {
    return "A request left no usage record, so it isn't included.";
  }
  if (reason === "Usage not recorded") {
    return "An attempt left no usage record, so it isn't included.";
  }
  return /^Missing \w+ price/.test(reason) ? "A model has no known price." : reason + ".";
}

export function rollup(shares: ReadonlyArray<Share>) {
  const models = new Map<string, ModelCost>();
  const reasons = new Set<string>();
  let usd: number | null = null;
  const modes = new Set<ModelUsage["billing"]>();
  let assumed = false;
  for (const { metrics, fraction } of shares) {
    if (!metrics) {
      reasons.add("Usage not recorded");
      continue;
    }
    if (metrics.partial) {
      for (const reason of metrics.partialReasons.length
        ? metrics.partialReasons
        : ["Incomplete usage"]) {
        reasons.add(reason);
      }
    }
    const amount = (metrics.reportedCost + metrics.estimatedCost) * fraction;
    if (amount || !metrics.partial) {
      usd = (usd ?? 0) + amount;
    }
    for (const item of metrics.byModel) {
      modes.add(item.billing);
      assumed ||= item.cacheLifetime === "assumed";
      const key = `${item.billing}:${item.model}`;
      const value: ModelCost = models.get(key) ?? {
        model: item.model,
        billing: item.billing,
        usd: null,
      };
      const part = (item.reportedCost + item.estimatedCost) * fraction;
      if (part || !metrics.partial) {
        value.usd = (value.usd ?? 0) + part;
      }
      models.set(key, value);
    }
  }
  const billing = modes.size > 1 ? "mixed" : (modes.values().next().value ?? "unknown");
  return {
    usd,
    billing,
    partial: reasons.size > 0,
    reasons: [...reasons],
    notes: [...new Set([...[...reasons].map(explain), ...(assumed ? [cacheNote] : [])])],
    byModel: [...models.values()],
  };
}
type Cost = ReturnType<typeof rollup>;

function average(cost: Cost, n: number) {
  return cost.usd === null || !n ? null : cost.usd / n;
}
function workflows(trials: ReadonlyArray<Trial>): Array<Share> {
  return trials.map(({ outcome }) => ({
    fraction: 1,
    metrics: outcome.metrics,
  }));
}
export function subjectCosts(trials: ReadonlyArray<Trial>) {
  const cost = rollup(workflows(trials));
  return { cost, costPerTrial: average(cost, trials.length) };
}

export function pairJudging(
  pairs: Array<Array<{ metrics: SessionTreeMetrics; wallMs: number }>>,
  partial: boolean,
) {
  const judged = pairs.filter((p) => p.length);
  const votes = judged.flat();
  // A pair request serves two reviews. Allocate half to each column.
  const cost = rollup(votes.map((v) => ({ metrics: v.metrics, fraction: 0.5 })));
  return {
    judgeCostPerTrial: average(cost, judged.length),
    judgeBilling: cost.billing,
    judgePartial: cost.partial || partial,
    judgeNotes: cost.notes,
    judgeCostReviews: judged.length,
    judgeTimePerTrial: judged.length
      ? votes.reduce((n, v) => n + v.wallMs, 0) / (2 * judged.length)
      : null,
    judgeTimeReviews: judged.length,
    judgeTimePartial: partial,
  };
}

export function judgeCosts(grades: ReadonlyArray<GradeRecord>) {
  const cost = rollup(
    grades.flatMap((g) =>
      g.status === "quota_exhausted" && !g.metrics ? [] : [{ metrics: g.metrics, fraction: 1 }],
    ),
  );
  return {
    cost,
    costPerVote: average(
      cost,
      grades.reduce((n, g) => n + g.scores.length, 0),
    ),
  };
}

// A blind request scores the whole case at once. Divide its measured cost
// evenly across its votes so different slices of a report add up exactly once.
export function runCosts(
  trials: ReadonlyArray<Trial>,
  grades: ReadonlyArray<GradeRecord>,
  history: Pick<RunSnapshot, "attempts" | "reviewAttempts" | "pairs"> & {
    runId?: string;
    lensSessions?: ReadonlyArray<SavedSession>;
  } = {},
  panel?: string,
) {
  const keys = new Set(trials.map(trialKey));
  const subjectShares = workflows([
    ...trials,
    ...(history.reviewAttempts ?? []).filter((t) => keys.has(trialKey(t))),
  ]);
  const subject = rollup(subjectShares);
  const sessions = history.lensSessions?.filter((v) => v.status !== "corrupt") ?? [];
  const extra = [...(history.attempts ?? []), ...(history.pairs ?? []), ...sessions].filter(
    (g) => !panel || g.panel === panel,
  );
  const panels = Map.groupBy(
    [
      ...grades.map((g) => ({
        ...g,
        keys: g.scores.length ? g.scores.map((s) => s.trialKey) : Object.values(g.unblind),
      })),
      ...extra.map((g) => ({ ...g, keys: Object.values(g.unblind) })),
    ],
    (g) => g.panel,
  );
  const all: Array<Share> = [];
  function combined(shares: Array<Share>) {
    const judge = rollup(shares);
    const total = rollup([...subjectShares, ...shares]);
    return { judge, total, costPerTrial: average(total, trials.length) };
  }
  const byPanel = [...panels]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([panel, records]) => {
      const shares = records.flatMap((g) => {
        // A cross-run pair belongs to its recording run. Split only among its local reviews.
        const all = g.keys.flatMap((k) => {
          if (!k.includes("/")) {
            return [k];
          }
          const [owner, key] = k.split("/");
          return owner === history.runId ? [key] : [];
        });
        const n = all.filter((k) => keys.has(k)).length;
        return n && (g.metrics || g.status !== "quota_exhausted")
          ? [{ metrics: g.metrics, fraction: n / all.length }]
          : [];
      });
      all.push(...shares);
      return { panel, ...combined(shares) };
    });
  return { subject, ...combined(all), byPanel };
}

function label(mode: string) {
  switch (mode) {
    case "subscription":
      return "API equiv.";
    case "api":
      return "est. spend";
    case "mixed":
      return "mixed";
    default:
      return "unattributed";
  }
}
export function money(cost: Cost, usd = cost.usd) {
  if (usd === null) {
    return cost.reasons.some((r) => r.startsWith("Missing ") || r.startsWith("Incomplete"))
      ? "unpriced"
      : "not recorded";
  }
  return `$${usd.toFixed(4)} ${label(cost.billing)}${cost.partial ? "*" : ""}`;
}

type RunCosts = ReturnType<typeof runCosts>;
export function costTable(groups: Array<{ name: string; costs: RunCosts }>) {
  const reasons = new Set(groups.flatMap((g) => g.costs.total.reasons));
  return [
    "## Costs (USD)",
    "",
    "API equiv. = subscription usage at API rates. Est. spend = paid API estimate. Mixed totals combine both. * Partial; only known amounts are included.",
    "",
    "Group | Subject | Judges | Total | Per trial",
    "---|---|---|---|---",
    ...groups.map(({ name, costs: c }) =>
      [name, money(c.subject), money(c.judge), money(c.total), money(c.total, c.costPerTrial)].join(
        " | ",
      ),
    ),
    "",
    ...[...reasons].map((reason) => `- ${reason}`),
    ...(groups.some((g) => g.costs.total.notes.includes(cacheNote)) ? [`- ${cacheNote}`] : []),
    "",
    "Group | Panel | Judge cost | Total with subject | Per trial",
    "---|---|---|---|---",
    ...groups.flatMap(({ name, costs }) =>
      costs.byPanel.map((p) =>
        [name, p.panel, money(p.judge), money(p.total), money(p.total, p.costPerTrial)].join(" | "),
      ),
    ),
    "",
    "Group | Role | Model | Cost",
    "---|---|---|---",
    ...groups.flatMap(({ name, costs }) => {
      const rows = (role: string, cost: Cost) =>
        cost.byModel.map((m) =>
          [
            name,
            role,
            m.model,
            m.usd === null
              ? "unpriced"
              : `$${m.usd.toFixed(4)} ${label(m.billing)}${cost.partial ? "*" : ""}`,
          ].join(" | "),
        );
      return [
        ...rows("Subject", costs.subject),
        ...costs.byPanel.flatMap((p) => rows(p.panel, p.judge)),
      ];
    }),
  ];
}
