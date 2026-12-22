import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readAnswered } from "../src/adapters/answered.ts";
import { grade } from "../src/adapters/judges.ts";
import { claudePluginKey } from "../src/adapters/pricing.ts";
import { loadRuns, store } from "../src/adapters/store.ts";
import { spendingLimit } from "../src/core/budget.ts";
import { gradeKey, planGrades } from "../src/core/blind.ts";
import { answeredBy } from "../src/core/builds.ts";
import { sha256 } from "../src/core/identity.ts";
import { trialKey } from "../src/core/matrix.ts";
import { summarizeSessionTree } from "../src/core/metrics.ts";
import { comparisonPlan, pairKey } from "../src/core/pairs.ts";
import type { PairRecord } from "../src/core/pairs.ts";
import { id, parseGrade, parseSpec, parseTrial } from "../src/core/parse.ts";
import { providerLimits } from "../src/core/quota.ts";
import { parseQuestion } from "../src/core/question-schema.ts";
import { evaluateQuestion, formatQuestions, select } from "../src/core/questions.ts";
import type { Answered, GradePlan, Trial } from "../src/core/types.ts";
import { parseModelHistory, splitVersions, versionOf } from "../src/core/versions.ts";
import { exclusion } from "../src/core/votes.ts";
import { publicQuestion } from "../src/core/web-evidence.ts";

const opus = "claude-agent/opus#medium",
  sol = "openai/gpt-6.2-sol#medium";
const by = (...models: Array<string>) => answeredBy(opus, models, "claude-transcript");
const until = Date.parse("2026-01-31T12:00:00Z");
const history = [
  { alias: "claude-agent/opus", name: "claude-opus-5-5", validUntil: "2026-01-31T12:00:00Z" },
];
const environment = {
  kind: "minimal",
  skills: [],
  instructions: [],
  mcps: [],
  projectConfig: "disable",
};
const spec = parseSpec({
  questions: [],
  cells: [],
  eval: "demo",
  reps: 1,
  timeout: 10,
  cases: ["one", "two"].map((name) => ({ id: name, prompt: "review" })),
  variants: [
    { id: "opus", model: opus, environment },
    { id: "sol", model: sol, environment },
  ],
});
const judges = [
  { id: id("opus"), model: opus },
  { id: id("sol"), model: sol },
];
const catalog = {
  cases: spec.cases,
  variants: spec.variants,
  panels: [{ id: id("p"), judges }],
};
const question = parseQuestion(
  "---\n" +
    JSON.stringify({
      id: "best",
      title: "Which?",
      purpose: "choose",
      area: "review",
      decision: "pick",
      judgePolicy: "all",
      selector: { eval: "demo", cases: "all", variants: ["opus", "sol"], panel: "p" },
      compare: { by: "model" },
      quality: { panel: "p", minShare: 0.6 },
      ruleVersion: 1,
      measures: ["score"],
      settle: {
        minCases: 2,
        minReps: 1,
        criteria: [
          { id: "pair", text: "Opus or Sol", kind: "preference", arm: "opus", against: "sol" },
        ],
      },
    }) +
    "\n---\nBackground",
);
const metrics = summarizeSessionTree([], {});
type Answer = Pick<Trial, "answered" | "version">;
function run(name: string, createdAt: number, reviewer: Answer = {}, judge: Answer = {}) {
  const trials = spec.cases.flatMap((c) =>
    spec.variants.map((v) => {
      const t = parseTrial({
        createdAt,
        caseId: c.id,
        variantId: v.id,
        rep: 1,
        outcome: {
          status: "completed",
          outputPath: "out",
          sessionId: "s",
          wallMs: 1,
          metrics: { ...metrics },
        },
      });
      return {
        ...t,
        reviewDigest: sha256(name + trialKey(t)),
        ...(v.id === "opus" ? reviewer : {}),
      };
    }),
  );
  const base = { spec, trials, grades: [], checks: [], runId: id(name) };
  const rows = select(question, [base], catalog);
  const pairs = spec.cases.flatMap((c) => {
    const own = (key: string) => {
      const row = rows.find((r) => r.task.id === c.id && r.key === key);
      return row ? [row] : [];
    };
    const [left] = own("opus"),
      [right] = own("sol");
    return left && right
      ? judges.map((j): PairRecord => {
          const plan = comparisonPlan({ left, right }, j, id("p"), "", 1);
          return {
            ...plan,
            ...(j.id === "opus" ? judge : {}),
            status: "completed",
            createdAt,
            voteId: crypto.randomUUID(),
            sessionId: "s",
            wallMs: 1,
            metrics,
            result: {
              preference: plan.unblind.A.includes("__opus__") ? "A" : "B",
              reasons: "Better",
              whatsDifferent: "Better",
              differences: [],
              falseAlarmIndexes: [],
            },
          };
        })
      : [];
  });
  return { ...base, pairs };
}
function comparisonPlanOf(p: PairRecord): GradePlan {
  const { judge, panel, draw, seed, processRef, packetDigest, unblind } = p;
  const { promptVersion, answerKeyVersion } = p;
  return {
    judge,
    panel,
    draw,
    seed,
    processRef,
    packetDigest,
    unblind,
    promptVersion,
    answerKeyVersion,
  };
}
const answer = (...runs: Array<ReturnType<typeof run>>) =>
  evaluateQuestion(question, runs, catalog);
const labelled = { version: { models: ["claude-opus-5-5"] } };

test("a label changes only the shown name", () => {
  const plain = run("1-a", until - 10);
  const label = <T extends object>(r: T) => ({ ...r, ...labelled });
  const named = {
    ...plain,
    trials: plain.trials.map((t) => (t.variantId === "opus" ? label(t) : t)),
    pairs: plain.pairs.map((p) => (p.judge.id === "opus" ? label(p) : p)),
  };
  const before = answer(plain),
    after = answer(named);
  expect(before.arms.map((a) => a.displayName)).toEqual(["Opus · medium", "Sol 6.2 · medium"]);
  expect(after.arms.map((a) => a.displayName)).toEqual(["Opus 5.5 · medium", "Sol 6.2 · medium"]);
  expect(after.quality?.groups[0].byJudge.map((j) => j.displayName)).toEqual([
    "Opus 5.5 · medium",
    "Sol 6.2 · medium",
  ]);
  expect(after.quality?.groups[0].pairs[0].votes[0].version).toEqual(labelled.version);
  expect(before.versionNotes).toEqual([
    "2 reviews by Opus count, but the version that answered wasn't recorded.",
    "2 judge votes by Opus count, but the version that answered wasn't recorded.",
  ]);
  expect(after.versionNotes).toEqual([]);
  // Everything else is the same answer.
  const same = (d: typeof before) =>
    JSON.parse(
      JSON.stringify({ ...d, versionNotes: [] }, (key, value: unknown) =>
        key === "version" ? undefined : value,
      ).replaceAll("Opus 5.5", "Opus"),
    );
  expect(same(after)).toEqual(same(before));
});

test("the newest version answers and earlier reviews stay visible without counting", () => {
  const old = run("1-old", until - 10, labelled, labelled);
  const next = run("2-new", until + 10, { answered: by("claude-opus-5-6") }, labelled);
  expect(answer(old).arms.map((a) => a.n)).toEqual([2, 2]);
  const d = answer(old, next);
  expect(d.arms.map((a) => [a.displayName, a.n])).toEqual([
    ["Opus 5.6 · medium", 2],
    ["Sol 6.2 · medium", 4],
  ]);
  // Votes keep counting whichever version judged them.
  expect(d.quality?.groups[0].pairs.flatMap((p) => p.votes)).toHaveLength(4);
  expect(d.quality?.groups[0].pairs.every((p) => p.left.startsWith("2-new/"))).toBe(true);
  expect(d.olderVersions).toEqual([
    {
      model: "claude-agent/opus",
      displayName: "Opus 5.5",
      reviews: 2,
      scores: 0,
      pairVotes: 4,
      reviewIds: ["1-old/one__opus__rep-1", "1-old/two__opus__rep-1"],
    },
  ]);
  const note =
    "Opus 5.6 now answers for Opus. Not counted: 2 reviews by Opus 5.5, with 0 scores and 4 pair votes on them.";
  expect(d.versionNotes[0]).toBe(note);
  expect(publicQuestion(d)).toMatchObject({
    olderVersions: [{ reviews: 2 }],
    versionNotes: [note],
  });
  expect(formatQuestions([d], true)).toContain(note);

  // Different judge versions count together and both are named.
  const mixed = answer(
    old,
    run("3-late", until + 20, labelled, { answered: by("claude-opus-5-6") }),
  );
  expect(mixed.quality?.groups[0].byJudge.map((j) => j.displayName)).toContain(
    "Opus 5.5 + Opus 5.6 · medium",
  );
  expect(mixed.olderVersions).toEqual([]);
});

test("a review of unknown version counts unless it predates the newest one", () => {
  const review = (createdAt: number, answered?: Answered, model = opus) => ({
    model,
    trial: { createdAt, answered },
  });
  const unknown = by();
  const split = (...rows: Array<ReturnType<typeof review>>) => {
    const { rows: kept, older } = splitVersions(rows);
    return [kept, older].map((group) => group.map((r) => r.trial.createdAt));
  };
  expect(split(review(1), review(2, unknown))).toEqual([[1, 2], []]);
  expect(split(review(1), review(2, by("claude-opus-5-6")), review(3, unknown))).toEqual([
    [2, 3],
    [1],
  ]);
  // Neither a mixed answer nor another family can speak for the alias.
  expect(
    split(
      review(1, by("claude-opus-5-5", "claude-opus-5-6")),
      review(2, by("claude-sonnet-5-6")),
      review(3, by("claude-opus-5-10")),
      review(4, by("claude-opus-5-6-20261201")),
    ),
  ).toEqual([[3], [1, 2, 4]]);
  // A named version is its own request. Only an answer recorded from another model rules it out.
  const named = (...models: Array<string>) => answeredBy(sol, models, "provider-response");
  expect(
    split(
      review(1, undefined, sol),
      review(2, named(), sol),
      review(3, named("gpt-6.2-sol-2026-12-01"), sol),
      review(4, named("gpt-else"), sol),
      review(5, named("gpt-6.2-sol", "gpt-else"), sol),
    ),
  ).toEqual([
    [1, 2, 3],
    [4, 5],
  ]);
});

test("a saved review answered by another model never reaches a question's answer", () => {
  const saved = run("1-a", 1);
  const answered = answeredBy(sol, ["gpt-else"], "provider-response");
  const wrong = {
    ...saved,
    trials: saved.trials.map((t): typeof t =>
      t.variantId === "sol" && t.caseId === "one"
        ? {
            ...t,
            ...parseTrial(JSON.parse(JSON.stringify({ ...t, answered }))),
            reviewDigest: t.reviewDigest,
          }
        : t,
    ),
  };
  expect(answer(saved).arms.map((a) => a.n)).toEqual([2, 2]);
  const d = answer(wrong);
  expect(d.arms.map((a) => a.n)).toEqual([2, 1]);
  expect(d.quality?.groups[0].pairs).toHaveLength(1);
  expect(d.versionNotes).toContain(
    "Not counted: 1 review asked of Sol 6.2 but answered by Gpt Else, with 0 scores and 2 pair votes on it.",
  );
});

test("a vote by another model or a mix never counts; an unknown one and older records do", () => {
  const plan: GradePlan = {
    draw: 1,
    promptVersion: "p",
    answerKeyVersion: "a",
    panel: id("panel"),
    judge: { id: id("judge"), model: opus },
    seed: 1,
    processRef: "r",
    packetDigest: "d",
    unblind: { A: "x" },
  };
  const vote = (answered?: Answered) =>
    exclusion({ ...plan, status: "completed", metrics: null, answered }, plan);
  expect(vote(by("claude-sonnet-5-6"))).toBe("wrong-model");
  expect(vote(by("claude-opus-5-6", "claude-opus-5-5"))).toBe("wrong-model");
  expect(vote(by("claude-opus-5-5"))).toBeUndefined();
  expect(vote(by())).toBeUndefined();
  expect(vote()).toBeUndefined();
});
test("the recorded answer never reaches a prompt, a plan or a vote's identity", () => {
  const { trials } = run("1-a", 1);
  const plan = (grades: Parameters<typeof planGrades>[5]) => [
    ...planGrades(
      trials.slice(0, 2).map((t) => ({ trialKey: trialKey(t), output: "review" })),
      spec.cases[0],
      catalog.panels[0],
      "",
      1,
      grades,
    ),
  ];
  const [first, second] = plan([]);
  const saved = parseGrade({
    ...first.plan,
    status: "completed",
    createdAt: 1,
    sessionId: "s",
    wallMs: 1,
    metrics: { ...metrics },
    scores: Object.values(first.plan.unblind).map((key) => ({
      voteId: key,
      trialKey: key,
      score: 5,
      reason: "ok",
      defects: null,
      falseAlarms: null,
      missingReason: "Score only",
    })),
  });
  const recorded = { ...saved, answered: by("claude-opus-5-6"), ...labelled };
  expect(gradeKey(recorded)).toBe(gradeKey(saved));
  expect(pairKey(recorded)).toBe(pairKey(saved));
  expect(plan([recorded])).toEqual(plan([saved]));
  expect(plan([recorded])).toEqual([second]);
  // Old records have no answer. A damaged one costs only the version, not the paid result.
  expect(saved.answered).toBeUndefined();
  const damaged = JSON.parse(JSON.stringify({ ...saved, answered: { status: "x" } }));
  expect(parseGrade(damaged)).toEqual(saved);
  expect(parseGrade(JSON.parse(JSON.stringify(recorded))).answered).toEqual(by("claude-opus-5-6"));
});

test("judge requests save who answered, whether or not the reply is usable", async () => {
  const root = mkdtempSync(join(tmpdir(), "judged-"));
  try {
    const key = id("1-a");
    const s = store(root, key);
    s.create(spec);
    const { pairs } = run(key, 1);
    const [first] = pairs;
    const reply = { winner: "A", summary: "Better", differences: [] };
    for (const output of [JSON.stringify(reply), "not a verdict"]) {
      await grade(
        {
          cancelled: false,
          run: () =>
            Promise.resolve({
              status: "completed",
              output,
              sessionId: "s",
              wallMs: 1,
              metrics: { ...metrics, partial: false, partialReasons: [] },
              answered: by("claude-opus-5-6"),
            }),
          async [Symbol.asyncDispose]() {},
        },
        s,
        { plan: comparisonPlanOf(first), c: spec.cases[0], pairPrompt: "x", reservedUsd: null },
        1,
        providerLimits(),
        spendingLimit(1),
      );
    }
    const [run1] = loadRuns(root, [key]);
    const six = { models: ["claude-opus-5-6"] };
    expect(run1.pairs.map(versionOf)).toEqual([six]);
    expect(run1.attempts.map((a) => [a.status, versionOf(a)])).toEqual([["invalid", six]]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a library labels old alias records by date without rewriting them", () => {
  const root = mkdtempSync(join(tmpdir(), "versions-"));
  try {
    const started = until - 1000;
    const key = id(`${started}-a`);
    const s = store(root, key);
    s.create(spec);
    const { trials } = run(key, 1);
    const times = [until, until + 1, until + 2, started];
    const answers = [undefined, undefined, by("claude-opus-5-6"), undefined];
    const [first] = trials;
    times.forEach((createdAt, i) =>
      s.saveTrial({ ...first, rep: i + 1, createdAt, answered: answers[i] }, []),
    );
    const [task] = spec.cases;
    const { plan } = [
      ...planGrades(
        [{ trialKey: trialKey(first), output: "x" }],
        task,
        catalog.panels[0],
        "",
        1,
        [],
      ),
    ][0];
    s.saveGrade({
      ...plan,
      status: "completed",
      scores: [],
      createdAt: null,
      missingReason: "Not captured",
      sessionId: null,
      wallMs: null,
      metrics: null,
    });
    const versions = () => {
      const [r] = loadRuns(root, [key]);
      return [...r.trials, ...r.grades].map((x) => versionOf(x));
    };
    const six = { models: ["claude-opus-5-6"] };
    const five = { models: ["claude-opus-5-5"] };
    expect(versions()).toEqual([undefined, undefined, six, undefined, undefined]);
    writeFileSync(join(root, "model-history.yaml"), JSON.stringify(history));
    // The undated grade takes its run's start.
    expect(versions()).toEqual([five, undefined, six, five, five]);
    expect(JSON.stringify(s.trials())).not.toContain('"version"');
    for (const bad of [
      { ...history[0], name: "claude-sonnet-5-5" },
      { ...history[0], alias: sol },
      { ...history[0], validUntil: "soon" },
    ]) {
      expect(() => parseModelHistory([bad])).toThrow();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("each request reads its own answer from a shared home", () => {
  const home = mkdtempSync(join(tmpdir(), "answered-"));
  const file = (path: string, lines: Array<object>) => {
    mkdirSync(dirname(join(home, path)), { recursive: true });
    writeFileSync(join(home, path), lines.map((l) => JSON.stringify(l)).join("\n"));
  };
  const models = (model: string, session?: string) =>
    readAnswered(home, model, session).answered.map((a) => a.model);
  try {
    expect(readAnswered(home, opus, "ses_a").status).toBe("unknown");
    const db = new Database(join(home, "opencode.db"));
    db.run("CREATE TABLE kv(key TEXT PRIMARY KEY,value TEXT)");
    for (const [session, transcript, model] of [
      ["ses_a", "aaaa", "claude-opus-5-5"],
      ["ses_b", "bbbb", "claude-opus-5-6"],
    ]) {
      db.run("INSERT INTO kv VALUES(?,?)", [
        `${claudePluginKey}:sessions/${session}`,
        JSON.stringify({ claudeSessionID: transcript }),
      ]);
      file(`.claude/projects/-work/${transcript}.jsonl`, [
        { type: "assistant", message: { id: transcript, model } },
      ]);
    }
    db.close();
    expect(models(opus, "ses_a")).toEqual(["claude-opus-5-5"]);
    expect(models(opus, "ses_b")).toEqual(["claude-opus-5-6"]);
    expect(models(opus, "ses_c")).toEqual([]);
    expect(readAnswered(home, opus).status).toBe("mixed");

    file("answered-models", [
      { model: "gpt-6.2-sol", kind: "primary", sessionID: "ses_a" },
      { model: "gpt-6.3-astra", kind: "primary", sessionID: "ses_b" },
      { model: "gpt-6.2-luna", kind: "title", sessionID: "ses_a" },
    ]);
    expect(readAnswered(home, sol, "ses_a")).toMatchObject({
      status: "match",
      answered: [{ model: "gpt-6.2-sol", responses: 1 }],
      auxiliary: [{ model: "gpt-6.2-luna", purpose: "title" }],
    });
    expect(models(sol, "ses_c")).toEqual([]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
