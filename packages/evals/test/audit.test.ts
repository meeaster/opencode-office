import { audit } from "./audit.fixture.ts";
import { audit as reportAudit, questionVotes } from "../src/core/audit.ts";
import { sha256 } from "../src/core/identity.ts";
import { answerKeyVersion, promptVersion } from "../src/core/blind.ts";
import type { RunSnapshot } from "../src/core/audit.ts";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { family, formatAuditJson, formatAuditMarkdown } from "../src/core/audit.ts";
import { trialKey } from "../src/core/matrix.ts";
import { summarizeSessionTree } from "../src/core/metrics.ts";
import { id, parseCase, parseVariant } from "../src/core/parse.ts";
import type { Trial, GradeRecord, Check } from "../src/core/types.ts";
import { loadAuditRuns, listRuns, store } from "../src/adapters/store.ts";

const a = "anthropic/claude-a",
  b = "openai/gpt-b";
function trial(variant: string, rep: number): Trial {
  const metrics = summarizeSessionTree(
    [
      {
        session: "s",
        toolCalls: 0,
        errors: 0,
        cost: 1,
        tokens: { input: 10, output: 2, reasoning: 3, cacheRead: 4, cacheWrite: 1 },
      },
    ],
    {},
  );
  return {
    caseId: id("sample"),
    variantId: id(variant),
    rep,
    outcome: { status: "completed", sessionId: "s", outputPath: "out", wallMs: rep * 10, metrics },
  };
}
function grade(
  model: string,
  trials: ReadonlyArray<Trial>,
  scores: Array<number>,
  seed = 1,
): GradeRecord {
  return {
    status: "completed" as const,
    draw: 1,
    promptVersion: promptVersion(undefined),
    answerKeyVersion: answerKeyVersion(undefined),
    sessionId: null,
    wallMs: null,
    metrics: null,
    missingReason: "Not recorded",
    panel: id("blind"),
    judge: { model, id: id(`judge-${seed}`) },
    seed,
    processRef: sha256(""),
    packetDigest: sha256(""),
    unblind: {},
    scores: scores.map((score, i) => ({
      defects: null,
      falseAlarms: null,
      missingReason: "Score only",
      voteId: crypto.randomUUID(),
      trialKey: trialKey(trials[i]),
      score,
      reason: "private reason",
    })),
  };
}
function check(t: Trial, status: Check["status"]): Check {
  return { trialKey: trialKey(t), id: id("quality"), status, output: "private log", wallMs: 1 };
}
function snapshot(name: string, n = 2, evalId = "demo"): RunSnapshot {
  const variants = [a, b].map((model, i) =>
    parseVariant({ id: i ? "b" : "a", model, environment: { kind: "personal" } }),
  );
  const trials = variants.flatMap((v) => Array.from({ length: n }, (_, i) => trial(v.id, i + 1)));
  return {
    runId: id(name),
    spec: {
      questions: [],
      cells: trials.map(({ caseId, variantId, rep }) => ({ caseId, variantId, rep })),
      eval: id(evalId),
      cases: [parseCase({ id: "sample", prompt: "task" })],
      variants,
      reps: n,
      timeout: 60,
    },
    trials,
    checks: [],
    grades: [
      grade(
        a,
        trials,
        trials.map(() => 7),
      ),
    ],
  };
}

test("shared cells average repeat passes, excluding unpaired votes and matching keys in other runs", () => {
  const r = snapshot("one"),
    t = r.trials;
  const second = snapshot("two", 1);
  const result = audit([
    {
      ...r,
      grades: [
        grade(a, t, [8, 5, 0]),
        { ...grade(a, t, [10, 7]), panel: id("other") },
        grade(b, t, [6, 7]),
      ],
    },
    { ...second, grades: [grade(b, second.trials, [0])] },
  ]);
  expect(result.judges[0]).toMatchObject({
    votes: 5,
    meanScore: 5,
    leniencyDelta: 1,
    meanPeerMae: 2,
    repeatedCells: 2,
    selfConsistencyDrift: 2,
    peers: [{ model: b, sharedCells: 2, mae: 2, withinOne: 0.5 }],
  });
  expect(result.judges[1]).toMatchObject({ leniencyDelta: -1, selfConsistencyDrift: null });
  expect(result.models[0].asJudge).toMatchObject({
    runs: 1,
    votes: 5,
    meanPeerMae: 2,
    selfConsistencyDrift: 2,
    confidence: "directional",
  });
  expect(result.models[0].asSubject?.meanJudgeScore).toBe(14 / 3);
});

test("family score gap needs three votes per side and recognizes the subscription provider", () => {
  const r = snapshot("one", 3);
  const compare = (scores: Array<number>) =>
    audit([{ ...r, grades: [grade("claude-agent/claude-z#high", r.trials, scores)] }]).judges[0]
      .familyBias;
  expect(compare([9, 8, 7, 6, 6])).toEqual({
    status: "insufficient_data",
    sameVotes: 3,
    crossVotes: 2,
    delta: null,
  });
  expect(compare([9, 8, 7, 6, 6, 6])).toEqual({
    status: "measured",
    sameVotes: 3,
    crossVotes: 3,
    delta: 2,
  });
});

test("case spread stays within runs, includes exact saturation and flaky thresholds", () => {
  const r = snapshot("one");
  const cases = audit([
    { ...r, grades: [grade(a, r.trials, [6, 8, 7, 8])] },
    snapshot("two", 1),
  ]).cases;
  expect(cases[0]).toMatchObject({
    min: 7,
    max: 7.5,
    range: 0.5,
    maxRepSpread: 2,
    flags: ["saturated", "flaky"],
  });
  expect(cases[1]).toMatchObject({ maxRepSpread: null, flags: ["saturated", "single_rep"] });
  expect(audit([{ ...r, grades: [grade(a, r.trials, [9, 9])] }]).cases[0].flags).toEqual([]);
});

test("alignment flags only measured trial mismatches, including timed-out checks", () => {
  const r = snapshot("one"),
    t = r.trials;
  const checks = [
    check(t[0], "passed"),
    check(t[1], "passed"),
    check(t[2], "passed"),
    { ...check(t[2], "timed_out"), id: id("timeout") },
  ];
  const result = audit([{ ...r, checks, grades: [grade(a, t, [5, 6, 8, 1])] }]);
  expect(result.checkAlignment.map((x) => x.flag)).toEqual([
    "missing_check_candidate",
    null,
    "brittle_check_candidate",
  ]);
  expect(result.checkAlignment[2].checkPassRate).toBe(0.5);
  expect(result.models[1].asSubject).toMatchObject({
    checkPassRate: 0.5,
    meanJudgeScore: 4.5,
    meanWallMs: 15,
    totalTokens: 40,
  });
  expect(result.models[1].asJudge).toBeNull();
});

test("operational reliability includes all attempts, missing cost and ungraded trials", () => {
  const r = snapshot("one");
  const trials = [...r.trials];
  const first = trials[0].outcome;
  if (first.status === "completed") {
    first.metrics.partial = true;
  }
  trials[2] = {
    ...trials[2],
    outcome: { status: "failed", exitCode: 1, reason: "process_exit", wallMs: 50 },
  };
  trials[3] = { ...trials[3], outcome: { status: "timed_out", wallMs: 80 } };
  const result = audit([{ ...r, trials, grades: [] }]);
  expect(result.ops).toEqual({
    trials: 4,
    quotaExhausted: 0,
    quotaExhaustedGrades: 0,
    quotaExhaustedVotes: 0,
    completionRate: 0.5,
    timeoutRate: 0.25,
    failureRate: 0.25,
    partialCostRate: 0.75,
    p50WallMs: 35,
    maxWallMs: 80,
  });
  expect(result.models[1].asSubject).toMatchObject({
    meanJudgeScore: null,
    checkPassRate: null,
    totalTokens: 0,
  });
  expect(result.cases[0].range).toBeNull();
  expect(audit([]).ops.completionRate).toBeNull();
});

test("evidence tiers count distinct runs independently by role and eval", () => {
  const runs = [snapshot("one", 8), snapshot("two", 6), snapshot("three", 1, "other")];
  const profile = (n: number) => audit(runs.slice(0, n)).models[0];
  expect(profile(1).asJudge?.confidence).toBe("directional");
  expect(profile(2).asJudge?.confidence).toBe("emerging");
  expect(profile(2).asSubject?.confidence).toBe("emerging");
  expect(profile(3).asJudge).toMatchObject({ votes: 30, runs: 3, confidence: "established" });
  expect(profile(3).asSubject).toMatchObject({
    trials: 15,
    runs: 3,
    confidence: "established",
    totalTokens: 300,
    runIds: ["one", "three", "two"],
  });
  expect(profile(3).asSubject?.byEval.map((s) => [s.eval, s.trials, s.confidence])).toEqual([
    ["demo", 14, "emerging"],
    ["other", 1, "directional"],
  ]);
  const small = audit([snapshot("one", 2), snapshot("two", 3)]).models[0];
  expect(small.asSubject?.confidence).toBe("emerging");
  expect(audit([snapshot("one"), snapshot("two")]).models[0].asSubject?.confidence).toBe(
    "directional",
  );
});

test("pure formats omit rationales, logs and missing numeric values", () => {
  const r = snapshot("one");
  const result = audit([{ ...r, checks: [check(r.trials[0], "failed")] }]);
  const json = formatAuditJson(result);
  expect(JSON.parse(json)).toEqual(result);
  expect(json).not.toContain("private");
  expect(formatAuditMarkdown(result)).toContain("saturated");
  expect(formatAuditMarkdown(audit([]))).not.toMatch(/NaN|undefined|Infinity/);
});

function cli(office: string, ...args: Array<string>) {
  const child = Bun.spawnSync(
    [process.execPath, join(import.meta.dir, "../src/cli.ts"), "audit", ...args],
    { env: { ...process.env, OFFICE_DIR: office } },
  );
  return { code: child.exitCode, out: child.stdout.toString(), err: child.stderr.toString() };
}
test("CLI discovers runs, intersects filters, validates input and leaves reports untouched", () => {
  const office = mkdtempSync(join(tmpdir(), "eval-audit-"));
  try {
    const root = join(office, "evals");
    expect(listRuns(root)).toEqual([]);
    const runs = [snapshot("first"), snapshot("next", 1, "other"), snapshot("third")];
    for (const r of runs) {
      const s = store(root, r.runId);
      s.create(r.spec);
      for (const t of r.trials) {
        s.saveTrial(t, []);
      }
      for (const g of r.grades) {
        s.saveGrade(g);
      }
    }
    expect(cli(office)).toEqual({
      code: 0,
      out: formatAuditMarkdown(reportAudit(runs, questionVotes([]))) + "\n",
      err: "",
    });
    const filtered = cli(office, "--format", "json", "--runs", "next,third", "--eval", "demo");
    expect(JSON.parse(filtered.out)).toEqual(reportAudit([runs[2]], questionVotes([])));
    for (const args of [
      ["--runs", "../bad"],
      ["--runs", "first,first"],
      ["--format", "csv"],
      ["--promote"],
      ["first"],
    ]) {
      expect(cli(office, ...args).code).toBe(1);
    }
    expect(existsSync(join(root, "reports"))).toBe(false);
    const file = store(root, runs[0].runId);
    const t = runs[0].trials[0];
    if (t.outcome.status !== "completed") {
      throw Error("Expected completed trial");
    }
    const outputPath = file.artifact(trialKey(t), "output", "A🌲");
    file.saveTrial({ ...t, outcome: { ...t.outcome, outputPath } }, []);
    expect(loadAuditRuns(root, [runs[0].runId])[0].characters.get(trialKey(t))).toBe(2);
  } finally {
    rmSync(office, { recursive: true, force: true });
  }
});

test("judge tendencies unblind reversed sides, separate key versions and require a peer majority", () => {
  const r = snapshot("pair", 1);
  const [left, right] = r.trials.map((t) => r.runId + "/" + trialKey(t));
  const g = grade(a, r.trials, [7, 10]);
  if (g.status !== "completed") {
    throw Error("Expected fixture scores");
  }
  const scores = g.scores.map((s) => ({ ...s, defects: [], falseAlarms: [] }));
  const pair = (model: string, reverse: boolean, preference: "A" | "B" | "none", draw = 1) => ({
    ...g,
    draw,
    judge: { model, id: id("judge") },
    createdAt: 1,
    wallMs: 1,
    metrics: summarizeSessionTree([], {}),
    sessionId: "s",
    voteId: crypto.randomUUID(),
    unblind: reverse ? { A: right, B: left } : { A: left, B: right },
    result: {
      preference,
      reasons: "private",
      whatsDifferent: "private",
      differences: [],
      falseAlarmIndexes: [],
    },
  });
  const run = {
    ...r,
    characters: new Map(r.trials.map((t, i) => [trialKey(t), i + 1])),
    grades: [{ ...g, scores }],
    pairs: [
      pair(a, false, "B"),
      pair(b, true, "A"),
      pair("other/m", false, "B"),
      pair(a, true, "none", 2),
      pair(b, false, "B", 2),
      pair("other/m", false, "A", 2),
    ],
  };
  const retired = { ...run.pairs[1], promptVersion: "old", voteId: "old" };
  const current = run.pairs[0];
  const filtered = reportAudit([{ ...run, pairs: [current, current, retired] }], {
    ordinary: new Set([scores[0].voteId]),
    pairs: new Set([current.voteId]),
  });
  expect(filtered.eligible).toEqual({ ordinary: 1, pairs: 1 });
  expect(filtered.historical).toEqual({ ordinary: 2, pairs: 3 });
  expect(filtered.judges.find((j) => j.model === a)?.tendencies.agreement).toEqual([]);
  expect(
    filtered.history.find((h) => h.promptVersion === "old")?.judges[0].tendencies.agreement,
  ).toEqual([]);
  const report = audit([run]).judges.find((j) => j.model === a)?.tendencies;
  expect(report).toMatchObject({
    scoreLength: { n: 2, r: 1 },
    longer: { yes: 1, n: 1 },
    ownFamily: { yes: 0, n: 1 },
    abstention: { yes: 1, n: 2 },
    sameDefects: { votes: 2 },
    majority: { yes: 1, n: 1 },
    agreement: [
      { model: b, yes: 1, n: 2 },
      { model: "other/m", yes: 1, n: 2 },
    ],
  });
  expect(
    audit([{ ...run, grades: [{ ...g, scores, answerKeyVersion: "stale" }] }]).judges[0].tendencies
      .unknownDefects,
  ).toBe(2);
});

test("family follows model vendors across shared gateways", () => {
  expect(family("opencode-go/glm-5.4#high")).toBe(family("zai/glm-5.4"));
  expect(family("opencode-go/deepseek-v4")).not.toBe(family("opencode-go/glm-5.4#high"));
  expect(family("zen/claude-sonnet")).toBe(family("claude-agent/opus#medium"));
});
