import type { QuestionDetail } from "./questions.ts";
import { tendencies } from "./tendencies.ts";
import type { GradePlan, SessionTreeMetrics } from "./types.ts";
import type { PairRecord } from "./pairs.ts";
import { gradeKey } from "./blind.ts";
import { byJudge, trialVotes } from "./votes.ts";
import { recallSaturated } from "./saturation.ts";
import { allNames } from "./versions.ts";
import type { VersionNames } from "./versions.ts";
import { judgeCosts, subjectCosts, money } from "./costs.ts";
import { quotaCounts } from "./quota.ts";
import { trialKey } from "./matrix.ts";
import type { Vote } from "./votes.ts";
import type { Check, Panel, GradeRecord, Id, RunSpec, Trial } from "./types.ts";

export type RunSnapshot = {
  readonly currentCases?: RunSpec["cases"];
  readonly references?: ReadonlyMap<Id, string>;
  readonly characters?: ReadonlyMap<string, number>;
  readonly runId: Id;
  readonly spec: RunSpec;
  readonly trials: ReadonlyArray<Trial>;
  readonly checks: ReadonlyArray<Check>;
  readonly panels?: ReadonlyArray<Panel>;
  readonly pairs?: ReadonlyArray<PairRecord>;
  readonly attempts?: ReadonlyArray<
    GradePlan & { status: string; metrics?: SessionTreeMetrics | null }
  >;
  readonly reviewAttempts?: ReadonlyArray<Trial>;
  readonly grades: ReadonlyArray<GradeRecord>;
};

function sum(values: Array<number>) {
  return values.reduce((total, value) => total + value, 0);
}

function mean(values: Array<number>) {
  return values.length ? sum(values) / values.length : null;
}

function passRate(checks: Array<Check>) {
  return mean(checks.map((c) => Number(c.status === "passed")));
}

function confidence(n: number, runs: number) {
  if (n < 5 || runs < 2) {
    return "directional";
  }
  return n >= 15 && runs >= 3 ? "established" : "emerging";
}

export function family(model: string) {
  const [provider, ...path] = model.toLowerCase().split("/");
  const name = path.at(-1)?.split("#")[0] ?? "";
  if (/^(claude|opus|sonnet|haiku)/.test(name)) {
    return "anthropic";
  }
  if (/^(gpt-|o[134]\b|codex)/.test(name)) {
    return "openai";
  }
  if (/^(gemini|gemma)/.test(name)) {
    return "google";
  }
  if (name.startsWith("glm")) {
    return "zai";
  }
  if (name.startsWith("deepseek")) {
    return "deepseek";
  }
  if (name.startsWith("qwen")) {
    return "alibaba";
  }
  if (name.startsWith("kimi")) {
    return "moonshot";
  }
  if (name.startsWith("llama")) {
    return "meta";
  }
  if (name.startsWith("grok")) {
    return "xai";
  }
  if (path.length > 1) {
    return path[0];
  }
  return provider === "claude-agent" ? "anthropic" : provider;
}

export function repeatDrift(group: ReadonlyArray<Vote>) {
  const repeats = [...Map.groupBy(group, (v) => gradeKey(v.grade)).values()].flatMap((items) => {
    if (items.length < 2) {
      return [];
    }
    const values = items.map((v) => v.score.score);
    return [Math.max(...values) - Math.min(...values)];
  });
  return repeats;
}
export function consensusDelta(score: number, peers: Array<number>) {
  const peerMean = mean(peers);
  return peerMean === null ? null : score - peerMean;
}
function cells({ characters, runId, spec, trials, checks, grades }: RunSnapshot) {
  const variants = new Map(spec.variants.map((v) => [v.id, v.model]));
  const results = Map.groupBy(checks, (c) => c.trialKey);
  const votes = trialVotes(grades);
  return trials.map((trial) => {
    const key = trialKey(trial);
    const model = variants.get(trial.variantId);
    if (!model) {
      throw Error(`Unknown setup for ${runId}/${key}`);
    }
    const task = spec.cases.find((c) => c.id === trial.caseId);
    const judges = byJudge(trial.outcome.status === "completed" ? (votes.get(key) ?? []) : []).map(
      ({ judge, scores, score, group }) => {
        const repeats = repeatDrift(group);
        return { judge, scores, score, repeats };
      },
    );
    return {
      runId,
      eval: spec.eval,
      trial,
      characters: characters?.get(key),
      key,
      model,
      task,
      votes: votes.get(key) ?? [],
      checks: results.get(key) ?? [],
      judges,
      score: mean(judges.map((j) => j.score)),
    };
  });
}

type Row = ReturnType<typeof cells>[number];

function observations(rows: Array<Row>) {
  return rows.flatMap((row) =>
    row.judges.map((j) => {
      const peers = row.judges.filter((p) => p.judge !== j.judge);

      return {
        ...j,
        runId: row.runId,
        same: family(row.model) === family(j.judge),
        delta: consensusDelta(
          j.score,
          peers.map((p) => p.score),
        ),
        peers: peers.map((p) => ({ model: p.judge, error: Math.abs(j.score - p.score) })),
      };
    }),
  );
}

type Observation = ReturnType<typeof observations>[number];

function bias(rows: Array<Observation>) {
  const same = rows.flatMap((r) => (r.same ? [r.score] : []));
  const cross = rows.flatMap((r) => (r.same ? [] : [r.score]));
  const counts = { sameVotes: same.length, crossVotes: cross.length };
  if (same.length < 3 || cross.length < 3) {
    return { ...counts, status: "insufficient_data", delta: null };
  }
  return {
    ...counts,
    status: "measured",
    delta: sum(same) / same.length - sum(cross) / cross.length,
  };
}

function judgeStats(rows: Array<Observation>, { name }: VersionNames) {
  const runIds = [...new Set(rows.map((r) => r.runId))].sort();
  const scores = rows.map((r) => r.score);
  const peers = [
    ...Map.groupBy(
      rows.flatMap((r) => r.peers),
      (p) => p.model,
    ),
  ].map(([model, pairs]) => ({
    model,
    displayName: name(model),
    sharedCells: pairs.length,
    mae: sum(pairs.map((p) => p.error)) / pairs.length,
    withinOne: pairs.filter((p) => p.error <= 1).length / pairs.length,
  }));
  const repeated = rows.flatMap((r) => r.repeats);
  const deltas = rows.flatMap((r) => (r.delta === null ? [] : [r.delta]));
  return {
    runs: runIds.length,
    runIds,
    votes: rows.reduce((n, r) => n + r.scores.length, 0),
    confidence: confidence(scores.length, runIds.length),
    meanScore: mean(scores),
    sharedCells: deltas.length,
    leniencyDelta: mean(deltas),
    meanPeerMae: mean(peers.map((p) => p.mae)),
    repeatedCells: repeated.length,
    selfConsistencyDrift: mean(repeated),
    familyBias: bias(rows),
    peers,
  };
}

function subjectStats(rows: Array<Row>) {
  const runIds = [...new Set(rows.map((r) => r.runId))].sort();
  const checks = rows.flatMap((r) => r.checks);
  return {
    runs: runIds.length,
    runIds,
    ...subjectCosts(rows.map((r) => r.trial)),
    trials: rows.length,
    confidence: confidence(rows.length, runIds.length),
    checks: checks.length,
    checkPassRate: passRate(checks),
    meanJudgeScore: mean(rows.flatMap((r) => (r.score === null ? [] : [r.score]))),
    meanWallMs: mean(rows.map((r) => r.trial.outcome.wallMs)),
    totalTokens: sum(
      rows.map(({ trial: { outcome } }) =>
        outcome.status === "completed" ? sum(Object.values(outcome.metrics.tokens)) : 0,
      ),
    ),
  };
}

function caseSignal(rows: Array<Row>) {
  return [...Map.groupBy(rows, (r) => r.trial.caseId)].map(([caseId, group]) => {
    const variants = [...Map.groupBy(group, (r) => r.trial.variantId)].map(([variantId, items]) => {
      const scores = items.flatMap((r) => (r.score === null ? [] : [r.score]));
      const repSpread = scores.length < 2 ? null : Math.max(...scores) - Math.min(...scores);
      return { variantId, reps: scores.length, mean: mean(scores), repSpread };
    });
    const means = variants.flatMap((v) => (v.mean === null ? [] : [v.mean]));
    const spreads = variants.flatMap((v) => (v.repSpread === null ? [] : [v.repSpread]));
    const min = means.length ? Math.min(...means) : null;
    const max = means.length ? Math.max(...means) : null;
    const range = min === null || max === null ? null : max - min;
    const maxRepSpread = spreads.length ? Math.max(...spreads) : null;
    const flags = [];
    if (recallSaturated(group)) {
      flags.push("saturated_defect_recall");
    }
    if (means.length >= 2 && range !== null && range <= 0.5) {
      flags.push("saturated");
    }
    if (maxRepSpread !== null && maxRepSpread >= 2) {
      flags.push("flaky");
    }
    if (variants.some((v) => v.reps === 1)) {
      flags.push("single_rep");
    }
    return {
      runId: group[0].runId,
      eval: group[0].eval,
      caseId,
      variants,
      min,
      max,
      range,
      maxRepSpread,
      flags,
    };
  });
}

function alignment(rows: Array<Row>) {
  return rows.flatMap(({ runId, eval: evalId, key, score, checks }) => {
    const rate = passRate(checks);
    if (rate === null || score === null) {
      return [];
    }
    const flag =
      rate === 1 && score < 6
        ? "missing_check_candidate"
        : rate < 1 && score >= 8
          ? "brittle_check_candidate"
          : null;
    return [
      { runId, eval: evalId, trialKey: key, checkPassRate: rate, meanJudgeScore: score, flag },
    ];
  });
}

function reliability(rows: Array<Row>) {
  const outcomes = rows.map((r) => r.trial.outcome);
  const times = outcomes.map((o) => o.wallMs).sort((a, b) => a - b);
  const n = times.length;
  const rate = (status: Trial["outcome"]["status"]) =>
    mean(outcomes.map((o) => Number(o.status === status)));
  return {
    trials: n,
    completionRate: rate("completed"),
    timeoutRate: rate("timed_out"),
    failureRate: rate("failed"),
    partialCostRate: mean(
      outcomes.map((o) => Number(o.status !== "completed" || o.metrics.partial)),
    ),
    p50WallMs: n ? (times[Math.floor((n - 1) / 2)] + times[Math.floor(n / 2)]) / 2 : null,
    maxWallMs: times.at(-1) ?? null,
  };
}

export function questionVotes(details: ReadonlyArray<QuestionDetail>) {
  return {
    ordinary: new Set(details.flatMap((d) => d.evidence.flatMap((e) => e.voteIds))),
    pairs: new Set(
      details.flatMap(
        (d) =>
          d.quality?.groups.flatMap((g) => g.pairs.flatMap((p) => p.votes.map((v) => v.voteId))) ??
          [],
      ),
    ),
  };
}

function sample(
  runs: ReadonlyArray<RunSnapshot>,
  include: (kind: "ordinary" | "pairs", version: string, id: string) => boolean,
  names: VersionNames,
) {
  const batches = runs.map((run) =>
    cells({
      ...run,
      grades: run.grades.flatMap((g) =>
        g.status === "completed"
          ? [
              {
                ...g,
                scores: g.scores.filter((v) => include("ordinary", g.promptVersion, v.voteId)),
              },
            ]
          : [],
      ),
    }),
  );
  const rows = batches.flat();
  const pairs = runs
    .flatMap((r) => r.pairs ?? [])
    .filter((v) => v.status === "completed")
    .filter((v) => include("pairs", v.promptVersion, v.voteId));
  const judgeTendencies = tendencies(
    new Map(rows.map((r) => [r.runId + "/" + r.key, r])),
    pairs,
    family,
  );
  const observed = Map.groupBy(observations(rows), (r) => r.judge);
  const stats = (model: string) => ({
    model,
    ...judgeStats(observed.get(model) ?? [], names),
    tendencies: judgeTendencies(model),
  });
  const models = new Set([...observed.keys(), ...pairs.map((p) => p.judge.model)]);
  return {
    batches,
    rows,
    models,
    stats,
    counts: { ordinary: sum(rows.map((r) => r.votes.length)), pairs: pairs.length },
  };
}

export function audit(
  runs: ReadonlyArray<RunSnapshot>,
  eligible: ReturnType<typeof questionVotes>,
) {
  const seen = new Set<string>();
  const names = allNames(runs);
  const current = sample(
    runs,
    (kind, _, id) => {
      if (!eligible[kind].has(id) || seen.has(id)) {
        return false;
      }
      seen.add(id);
      return true;
    },
    names,
  );
  const { batches, rows } = current;
  const history = (["ordinary", "pairs"] as const).flatMap((kind) => {
    const versions = new Set(
      runs.flatMap((r) =>
        (kind === "ordinary" ? r.grades : (r.pairs ?? [])).flatMap((v) =>
          v.status === "completed" ? [v.promptVersion] : [],
        ),
      ),
    );
    return [...versions].sort().map((promptVersion) => {
      const past = sample(runs, (k, v) => k === kind && v === promptVersion, names);
      return {
        kind,
        promptVersion,
        votes: past.counts[kind],
        judges: [...past.models].map(past.stats),
      };
    });
  });
  const historical = (kind: string) =>
    sum(history.flatMap((h) => (h.kind === kind ? [h.votes] : [])));
  const subjects = Map.groupBy(rows, (r) => r.model);
  const grades = Map.groupBy(
    runs.flatMap((r) => r.grades),
    (g) => g.judge.model,
  );
  const counts = new Map<string, { valid: number; invalid: number }>();
  for (const run of runs) {
    for (const g of [...run.grades, ...(run.pairs ?? []), ...(run.attempts ?? [])]) {
      if (g.status !== "completed" && g.status !== "invalid") {
        continue;
      }
      const n = counts.get(g.judge.model) ?? { valid: 0, invalid: 0 };
      n[g.status === "completed" ? "valid" : "invalid"]++;
      counts.set(g.judge.model, n);
    }
  }
  const judges = [...new Set([...current.models, ...counts.keys()])].map((model) => {
    const { valid, invalid } = counts.get(model) ?? { valid: 0, invalid: 0 };
    const requests = valid + invalid;
    return {
      requests,
      valid,
      invalid,
      ...current.stats(model),
      invalidRate: requests ? invalid / requests : null,
      displayName: names.name(model),
      ...judgeCosts(grades.get(model) ?? []),
    };
  });
  const models = [...new Set([...subjects.keys(), ...judges.map((j) => j.model)])]
    .sort()
    .map((model) => {
      const trials = subjects.get(model);
      const asSubject = trials
        ? {
            ...subjectStats(trials),
            byEval: [...Map.groupBy(trials, (r) => r.eval)].map(([evalId, items]) => ({
              eval: evalId,
              ...subjectStats(items),
            })),
          }
        : null;
      const asJudge = judges.find((j) => j.model === model) ?? null;
      return { model, displayName: names.name(model), asSubject, asJudge };
    });
  return {
    eligible: current.counts,
    historical: { ordinary: historical("ordinary"), pairs: historical("pairs") },
    history,
    runIds: runs.map((r) => r.runId),
    judges,
    cases: batches.flatMap(caseSignal),
    checkAlignment: alignment(rows),
    ops: {
      ...reliability(rows),
      ...quotaCounts(
        rows.map((r) => r.trial),
        runs.flatMap((r) => r.grades),
      ),
    },
    models,
  };
}

type Summary = ReturnType<typeof audit>;

export function formatAuditJson(summary: Summary) {
  return JSON.stringify(summary, null, 2);
}

const num = (n: number | null) => (n === null ? "—" : n.toFixed(2));
const pct = (n: number | null) => (n === null ? "—" : `${Number((100 * n).toFixed(1))}%`);

export function formatAuditMarkdown({
  eligible,
  historical,
  history,
  runIds,
  judges,
  cases,
  checkAlignment,
  ops,
  models,
}: Summary) {
  const flags = checkAlignment.filter((c) => c.flag);
  return [
    "# Evaluation audit",
    "",
    `Runs: ${runIds.join(", ") || "none"}`,
    `Trials: ${ops.trials} · completed ${pct(ops.completionRate)} · timeout ${pct(ops.timeoutRate)} · failed ${pct(ops.failureRate)} · partial cost ${pct(ops.partialCostRate)} · wall ms p50/max ${ops.p50WallMs ?? "—"}/${ops.maxWallMs ?? "—"}`,
    "",
    `Quota exhausted: ${ops.quotaExhausted} trials, ${ops.quotaExhaustedGrades} judge requests (${ops.quotaExhaustedVotes} votes).`,
    "",
    `Eligible / all completed votes: ordinary ${eligible.ordinary}/${historical.ordinary}, pairs ${eligible.pairs}/${historical.pairs}. Costs and failures include all records.`,
    ...history.map((h) => `- Historical ${h.kind} · ${h.promptVersion}: ${h.votes} votes`),
    "## Judges · eligible evidence",
    "",
    ...judges.map(
      (j) =>
        `- ${j.model}: ${j.votes} votes (${j.confidence}), invalid ${j.invalid}/${j.requests} (${pct(j.invalidRate)}), ${money(j.cost, j.costPerVote)} per vote, mean ${num(j.meanScore)}, leniency Δ ${num(j.leniencyDelta)}, peer MAE ${num(j.meanPeerMae)}, repeat drift ${num(j.selfConsistencyDrift)} (n=${j.repeatedCells}), family Δ ${j.familyBias.delta === null ? j.familyBias.status : num(j.familyBias.delta)} (${j.familyBias.sameVotes}/${j.familyBias.crossVotes} same/cross)`,
    ),
    ...judges.map(
      ({ model, tendencies: t }) =>
        `- ${model}: score/length r ${num(t.scoreLength.r)} (n=${t.scoreLength.n}), longer ${t.longer.yes}/${t.longer.n}, equal defects ${t.sameDefects.longer.yes}/${t.sameDefects.longer.n}, abstained ${t.abstention.yes}/${t.votes}, agrees with majority ${t.majority.yes}/${t.majority.n}`,
    ),
    ...judges.flatMap((j) =>
      j.peers
        .filter((p) => j.model < p.model)
        .map(
          (p) =>
            `- ${j.model} ↔ ${p.model}: MAE ${num(p.mae)}, within 1 ${pct(p.withinOne)} (n=${p.sharedCells})`,
        ),
    ),
    "",
    "## Cases",
    "",
    ...cases.map(
      (c) =>
        `- ${c.runId} ${c.eval}/${c.caseId}: ${num(c.min)}–${num(c.max)} (range ${num(c.range)}), rep spread ${num(c.maxRepSpread)}${c.flags.length ? ` · ${c.flags.join(", ")}` : ""}`,
    ),
    "",
    "## Check alignment",
    "",
    `${flags.length} flagged / ${checkAlignment.length} comparable trials`,
    ...flags.map(
      (c) =>
        `- ${c.runId} ${c.trialKey}: ${c.flag} (${pct(c.checkPassRate)} passed, score ${num(c.meanJudgeScore)})`,
    ),
    "",
    "## Subjects",
    "",
    ...models.flatMap(({ model, asSubject: s }) =>
      s
        ? [
            `- ${model}: ${s.trials} trials in ${s.runs} runs (${s.confidence}), checks ${pct(s.checkPassRate)}, score ${num(s.meanJudgeScore)}, ${num(s.meanWallMs)} ms mean, ${s.totalTokens} tokens, ${money(s.cost, s.costPerTrial)} per trial`,
          ]
        : [],
    ),
  ].join("\n");
}
