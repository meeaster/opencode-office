import { audit } from "./audit.fixture.ts";
import { sha256 } from "../src/core/identity.ts";
import { answerKeyVersion, promptVersion } from "../src/core/blind.ts";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pricingContext, claudeModelsKey } from "../src/adapters/pricing.ts";
import { metrics } from "../src/adapters/session-db.ts";
import { formatAuditMarkdown } from "../src/core/audit.ts";
import { trialKey } from "../src/core/matrix.ts";
import { cacheLifetimes } from "../src/core/builds.ts";
import { billingMode, summarizeSessionTree, withCacheLifetimes } from "../src/core/metrics.ts";
import { id, parseGrade, parseMetrics, parseTrial, parseSpec } from "../src/core/parse.ts";
import { aggregateRun, formatMarkdownReport } from "../src/core/report.ts";
import type { Trial, GradeRecord } from "../src/core/types.ts";

const tokens = { input: 100, output: 10, reasoning: 5, cacheRead: 50, cacheWrite: 1 };
const row = { session: "s", model: "paid/lead", toolCalls: 0, errors: 0, tokens };

test("cache lifetimes are priced separately for each role before summing", () => {
  const main = "claude-agent/opus#medium",
    worker = "claude-agent/sonnet#low";
  const rows = [main, worker].map((model) => ({
    ...row,
    model,
    tokens: { input: 0, output: 0, reasoning: 0, cacheWrite: 100_000, cacheRead: 0 },
  }));
  const rates = { "claude-agent/opus": { input: 5 }, "claude-agent/sonnet": { input: 3 } };
  const times = new Map([
    [main, { short: 0, hour: 100_000 }],
    [worker, { short: 100_000, hour: 0 }],
  ]);
  const all = withCacheLifetimes(summarizeSessionTree(rows, rates), times);
  expect(all.estimatedCost).toBe(1.375);
  expect(all.byModel.map((m) => m.estimatedCost)).toEqual(
    rows.map((r) => withCacheLifetimes(summarizeSessionTree([r], rates), times).estimatedCost),
  );
});

test("session tree prices each message and model once, including cache and reasoning", () => {
  const dir = mkdtempSync(join(tmpdir(), "eval-cost-"));
  try {
    const path = join(dir, "db");
    const db = new Database(path, { create: true });
    try {
      db.run("CREATE TABLE session_v2(id,parent_id)");
      db.run("CREATE TABLE session_message(id,session_id,type,data)");
      db.run("CREATE TABLE session_part(message_id,type,data)");
      db.run("INSERT INTO session_v2 VALUES ('s',NULL),('child','s'),('outside',NULL)");
      for (const [session, model, cost] of [
        ["s", "lead", 1],
        ["s", "lead", 0],
        ["child", "worker", 0],
        ["outside", "other", 200],
      ] as const) {
        db.run("INSERT INTO session_message VALUES (?,?, 'assistant',?)", [
          model,
          session,
          JSON.stringify({
            model: { providerID: "paid", id: model, variant: "high" },
            tokens: { input: 100, output: 10, reasoning: 5, cache: { read: 50, write: 1 } },
            cost,
          }),
        ]);
      }
    } finally {
      db.close();
    }
    const usage = metrics(path, "s", {
      "paid/lead": { input: 2, output: 10, cacheRead: 1, cacheWrite: 5 },
      "paid/worker": {
        input: 1,
        output: 1,
        cacheRead: 1,
        cacheWrite: 1,
        tiers: [{ above: 150, rates: { input: 3, output: 5, cacheRead: 1, cacheWrite: 2 } }],
      },
    });
    expect(usage).toMatchObject({
      reportedCost: 1,
      subagents: 1,
      partial: false,
      tokens: { input: 300, cacheRead: 150, reasoning: 15 },
    });
    expect(usage.byModel?.find((m) => m.model === "paid/lead#high")?.estimatedCost).toBeCloseTo(
      405 / 1e6,
      9,
    );
    expect(usage.byModel?.find((m) => m.model === "paid/worker#high")?.estimatedCost).toBeCloseTo(
      427 / 1e6,
      9,
    );
    expect(usage.estimatedCost).toBeCloseTo(832 / 1e6, 9);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("current OpenCode models.dev cache, subscription aliases and missing prices", () => {
  const dir = mkdtempSync(join(tmpdir(), "eval-pricing-"));
  try {
    const path = join(dir, "db"),
      db = new Database(path, { create: true });
    const cost = [{ input: 1, output: 2, cache: { read: 3, write: 4 } }];
    const snapshots = [
      { info: { id: "google" }, models: [{ id: "fixture", cost }] },
      { info: { id: "anthropic" }, models: [{ id: "versioned", cost }] },
    ];
    try {
      db.run("CREATE TABLE kv(key,value)");
      db.run("CREATE TABLE credential(integration_id,active,value)");
      db.run("INSERT INTO credential VALUES ('openai',1,?)", [JSON.stringify({ type: "oauth" })]);
      db.run("INSERT INTO kv VALUES (?,?),(?,?)", [
        "models-dev:v9:catalog",
        JSON.stringify({
          digest: "test",
          base: Buffer.from(Bun.gzipSync(JSON.stringify(snapshots))).toString("base64"),
        }),
        claudeModelsKey,
        JSON.stringify({ models: [{ id: "alias", resolvedModel: "versioned" }] }),
      ]);
    } finally {
      db.close();
    }
    const { pricing, subscriptions } = pricingContext(path);
    expect(billingMode("openai/demo", subscriptions)).toBe("subscription");
    expect(billingMode("openai/demo")).toBe("api");
    expect(billingMode("custom/model", new Set(["custom"]))).toBe("subscription");
    expect(billingMode("opencode-go/fixture")).toBe("api");
    // Evals only ever signs in to Claude Code with a subscription.
    expect(billingMode("claude-agent/alias")).toBe("subscription");
    // The Claude alias writes one token to its cache at twice the input price.
    for (const [model, cost] of [
      ["google/fixture#high", 284],
      ["claude-agent/alias", 282],
    ] as const) {
      const usage = summarizeSessionTree([{ ...row, model }], pricing, new Set(["google"]));
      expect(usage.partial).toBe(false);
      expect(usage.byModel?.[0].billing).toBe("subscription");
      expect(usage.estimatedCost).toBeCloseTo(cost / 1e6, 9);
    }
    const unknown = summarizeSessionTree([row], pricing);
    expect(unknown.partial).toBe(true);
    expect(unknown.partialReasons).toContain("Missing input price for paid/lead");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const opusPrice = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 };
const million = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 1e6 };
const opusUsage = (model: string) =>
  summarizeSessionTree([{ ...row, model, tokens: million }], {
    "claude-agent/opus": opusPrice,
    "anthropic/opus": opusPrice,
  });
test("Claude Code's cache writes cost what their lifetime costs, an hour unless the record says", () => {
  expect(opusUsage("claude-agent/opus#medium")).toMatchObject({
    estimatedCost: 8,
    byModel: [{ cacheLifetime: "assumed", cacheWriteUsd: 8 }],
  });
  // OpenCode's own requests ask for five minutes, the listed price.
  expect(opusUsage("anthropic/opus").estimatedCost).toBe(5);
  expect(opusUsage("anthropic/opus").byModel[0].cacheLifetime).toBeUndefined();

  const line = (id: string, short: number, hour: number) =>
    JSON.stringify({
      type: "assistant",
      message: {
        id,
        usage: {
          cache_creation: { ephemeral_5m_input_tokens: short, ephemeral_1h_input_tokens: hour },
        },
      },
    });
  // Each content block repeats its message's usage, and the last line can be cut off.
  const seen = cacheLifetimes(
    [
      line("1", 100, 200),
      line("1", 100, 200),
      line("2", 0, 100),
      line("3", 9, 9).slice(0, -4),
    ].join("\n"),
  );
  expect(seen).toEqual({ short: 100, hour: 300 });
  const known = withCacheLifetimes(opusUsage("claude-agent/opus#medium"), seen);
  expect(known.estimatedCost).toBeCloseTo(0.25 * 5 + 0.75 * 8, 9);
  expect(known.byModel[0]).toMatchObject({ cacheLifetime: "recorded" });
  expect(withCacheLifetimes(opusUsage("claude-agent/opus"), { short: 0, hour: 0 })).toEqual(
    opusUsage("claude-agent/opus"),
  );
});

test("saved Claude costs are corrected when read, once, and only at a rate the record proves", () => {
  const used = { input: 1000, output: 2000, reasoning: 0, cacheRead: 3e6, cacheWrite: 4e5 };
  const saved = (estimatedCost: number, model = "claude-agent/opus#medium") => ({
    tokens: used,
    byModel: [{ model, billing: "api", tokens: used, reportedCost: 0, estimatedCost }],
    reportedCost: 0,
    estimatedCost,
    toolCalls: 0,
    subagents: 0,
    errors: 0,
    partial: false,
    partialReasons: [],
  });
  // 0.004 input, 0.04 output, 0.6 read and 2.0 written at the five-minute price.
  const read = parseMetrics(saved(2.644));
  expect(read.estimatedCost).toBeCloseTo(2.644 + 1.2, 9);
  expect(read.byModel[0]).toMatchObject({ billing: "subscription", cacheLifetime: "assumed" });
  expect(read.byModel[0].cacheWriteUsd).toBeCloseTo(3.2, 9);
  expect(parseMetrics(read)).toEqual(read);
  expect(parseMetrics(saved(2.644, "openai/gpt"))).toMatchObject({
    estimatedCost: 2.644,
    byModel: [{ billing: "api" }],
  });
  // No list price explains this total, so nothing is invented.
  expect(parseMetrics(saved(2.7))).toMatchObject({
    estimatedCost: 2.7,
    partial: true,
    partialReasons: ["Cache writes priced for five minutes for claude-agent/opus#medium"],
  });
});

function trial(variantId: string, caseId = "case"): Trial {
  return parseTrial({
    createdAt: 1,
    caseId,
    variantId,
    rep: 1,
    outcome: {
      status: "completed",
      outputPath: "out",
      sessionId: "s",
      wallMs: 100,
      metrics: summarizeSessionTree([{ ...row, cost: 2 }], {}),
    },
  });
}
function grade(panel: string, trials: Array<Trial>, amount?: number): GradeRecord {
  const model = "opencode-go/judge";
  return parseGrade({
    createdAt: 1,
    status: "completed",
    draw: 1,
    promptVersion: promptVersion(undefined),
    answerKeyVersion: answerKeyVersion(undefined),
    missingReason: "Not captured",
    panel,
    judge: { model, id: "j" },
    seed: 1,
    processRef: sha256(""),
    packetDigest: sha256(""),
    unblind: {},
    scores: trials.map((t) => ({
      defects: null,
      falseAlarms: null,
      missingReason: "Score only",
      voteId: crypto.randomUUID(),
      trialKey: trialKey(t),
      score: 8,
      reason: "ok",
    })),
    sessionId: amount === undefined ? null : "judge",
    wallMs: amount === undefined ? null : 300,
    metrics:
      amount === undefined
        ? null
        : summarizeSessionTree([{ ...row, model, cost: amount }], {}, new Set(["opencode-go"])),
  });
}

test("report shares one judge bill across variants, cases and panels; audit denominators count votes", () => {
  const trials = [trial("a"), trial("b"), trial("a", "second")];
  const grades = [
    grade("p", trials.slice(0, 2), 1),
    grade("q", trials.slice(0, 2), 3),
    grade("p", trials.slice(2), 2),
  ];
  const report = aggregateRun({ trials, checks: [], grades, spec: { cases: [] } });
  expect(report.costs).toMatchObject({
    subject: { usd: 6, billing: "api" },
    judge: { usd: 6, billing: "subscription" },
    total: { usd: 12, billing: "mixed", partial: false },
    costPerTrial: 4,
  });
  expect(report.variants[0].costs.byPanel).toMatchObject([
    { panel: "p", judge: { usd: 2.5 }, total: { usd: 6.5 } },
    { panel: "q", judge: { usd: 1.5 }, total: { usd: 5.5 } },
  ]);
  expect(report.cases.map((c) => c.costs.total.usd)).toEqual([8, 4]);
  expect(
    aggregateRun({ trials, checks: [], grades, spec: { cases: [] } }, id("q")).costs.judge.usd,
  ).toBe(6);
  expect(report.grades[0]).toMatchObject({
    wallMs: 300,
    sessionId: "judge",
    metrics: { tokens, byModel: [{ model: "opencode-go/judge", reportedCost: 1 }] },
  });
  const spec = parseSpec({
    questions: [],
    cells: [],
    eval: "demo",
    reps: 1,
    timeout: 1,
    cases: [],
    variants: ["a", "b"].map((v) => ({
      id: v,
      model: row.model,
      environment: { kind: "personal" },
    })),
  });
  const summary = audit([{ runId: id("run"), spec, trials, grades, checks: [] }]);
  expect(summary.judges[0].costPerVote).toBeCloseTo(6 / 5);
  expect(summary.models.find((m) => m.model === row.model)?.asSubject?.costPerTrial).toBe(2);
  expect(formatAuditMarkdown(summary)).toContain("$1.2000 API equiv. per vote");
  expect(formatMarkdownReport(report)).toContain("$6.0000 est. spend");
});

test("uncaptured judge usage is explicitly partial", () => {
  const t = trial("a");
  const report = aggregateRun({
    trials: [t],
    checks: [],
    grades: [grade("p", [t])],
    spec: { cases: [] },
  });
  expect(report.costs.judge).toMatchObject({
    usd: null,
    partial: true,
    reasons: ["Usage not recorded"],
  });
});
