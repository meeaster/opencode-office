import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { modelsDevPrices } from "@office/core/opencode/prices";
import { snapshot } from "../plugin/metrics.ts";
import type { Run } from "../plugin/metrics.ts";
import { mapJobs } from "../plugin/operations.ts";
import { revision, save } from "../plugin/store.ts";
import { execution, followed, Tracker } from "../plugin/tracker.ts";
import type { Observation } from "../plugin/tracker.ts";

const model = { providerID: "demo", id: "small", variant: "low" };
const tokens = { input: 800, output: 100, reasoning: 200, cache: { read: 800, write: 100 } };
const prices = modelsDevPrices(JSON.stringify({
  demo: { models: { small: { cost: {
    input: 1, output: 2,
    tiers: [{ tier: { type: "context", size: 1600 }, input: 4, output: 8, cache_read: 1, cache_write: 5 }],
  } } } },
}));
const book = { prices, fetchedAt: "2026-12-11T00:00:00.000Z" };

function trial() {
  const root = execution("parent", 1);
  const run: Run = {
    workflow: "triage", runId: "one", revision: { workflowHash: null, configHash: null, gitCommit: null },
    root, executions: [root], requests: [], tools: [], compactions: [], gaps: new Set(),
  };

  return new Tracker(run);
}

test("usage is direct, deduplicated across retries and compactions, with reported cost preferred over the selected tier", () => {
  const tracker = trial();
  const child = tracker.child(tracker.run.root, "worker", 2);

  child.role = "reviewer";
  const step = { sessionID: "parent", assistantMessageID: "answer" };
  const manual: Observation = {
    id: "manual", created: 9, type: "session.compaction.ended",
    data: { sessionID: "parent", reason: "manual", cost: 0.03, model, tokens },
  };
  const events: Array<Observation> = [
    { id: "start", created: 3, type: "session.step.started", data: { ...step, model, started: 2 } },
    { id: "retry", created: 4, type: "session.retry.scheduled", data: { ...step, attempt: 1 } },
    { id: "end", created: 5, type: "session.step.ended", data: { ...step, tokens, cost: 0.45 } },
    { id: "auto", created: 6, type: "session.compaction.ended", data: { sessionID: "worker", reason: "auto", tokens, cost: 0, model } },
    { id: "failed", created: 7, type: "session.compaction.failed", data: { sessionID: "worker", reason: "auto" } },
    { id: "worker-ok", created: 8, type: "session.execution.succeeded", data: { sessionID: "worker" } },
    { id: "worker-cleanup", created: 9, type: "session.deleted", data: { sessionID: "worker" } },
    manual, manual,
    { id: "done", created: 10, type: "session.execution.succeeded", data: { sessionID: "parent" } },
  ];

  for (const event of events) {
    expect(followed).toContain(event.type);
    tracker.observe(event);
  }
  const result = snapshot(tracker.run, book);

  expect(result.summary).toMatchObject({
    requests: 4, retries: 1, subagents: 1, compactions: { completed: 2, manual: 1, automatic: 1, failed: 1 },
    cost: { coverage: "partial", reported: 0.48, unpricedRequests: 1 },
  });
  expect(result.summary.cost.estimated).toBeCloseTo((800 * 4 + 300 * 8 + 800 + 100 * 5) / 1e6, 10);
  expect(result.executions[0].compactions).toEqual({ completed: 1, manual: 1, automatic: 0, failed: 0 });
  expect(result.executions[1]).toMatchObject({ status: "completed", compactions: { completed: 1, automatic: 1, failed: 1 } });
  expect(result.byRole.find(row => row.role === "reviewer")?.cost.reported).toBe(0);
  expect(result.byModel[0].model?.effort).toBe("low");
  expect(result.rates).toEqual([{ id: "demo/small@1600", modelKey: "demo/small", contextAbove: 1600, fetchedAt: book.fetchedAt, usdPerMillion: { input: 4, output: 8, cacheRead: 1, cacheWrite: 5 } }]);
  expect(result.capture.complete).toBe(false);
});

test("background work can wake the coordinator; cancellation closes incomplete work and never silently prices missing usage as zero", () => {
  const tracker = trial();

  tracker.pending.add("parent");
  tracker.observe({ type: "session.execution.succeeded", id: "idle", created: 3, data: { sessionID: "parent" } });
  expect(tracker.run.root.status).toBe("running");
  tracker.observe({ type: "session.step.started", id: "second", created: 4, data: { sessionID: "parent", assistantMessageID: "x", started: 4, model } });
  tracker.observe({ type: "session.execution.interrupted", id: "stop", created: 7, data: { sessionID: "parent", reason: "user" } });
  const recorded = snapshot(tracker.run);

  expect(recorded.status).toBe("cancelled");
  expect(recorded.requests[0].status).toBe("interrupted");
  expect(recorded.summary.cost).toMatchObject({ coverage: "unknown", total: null });
});

test("run snapshots update one file and do not change the procedure fingerprint", () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-run-"));

  try {
    mkdirSync(join(dir, "skill"));
    writeFileSync(join(dir, "skill/SKILL.md"), "Inspect");
    const original = revision(dir);
    const tracker = trial();

    save(dir, tracker.run);
    tracker.stop("completed", 4);
    save(dir, tracker.run);
    const files = readdirSync(join(dir, "runs"));

    expect(files).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(dir, "runs", files[0]), "utf8"))).toMatchObject({ status: "completed", durationMs: 3 });
    writeFileSync(join(dir, "journal.md"), "notes");
    expect(revision(dir)).toEqual(original);
    writeFileSync(join(dir, "config.json"), "{}");
    expect(revision(dir).configHash).not.toBe(original.configHash);
    expect(revision(dir).workflowHash).toBe(original.workflowHash);
    writeFileSync(join(dir, "skill/SKILL.md"), "Fix");
    expect(revision(dir).workflowHash).not.toBe(original.workflowHash);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fan-out bounds in-flight work, preserves inventory order and reports every rejected, missing or misattributed item", async () => {
  const items = ["first", "second", "missing", "wrong", "failed"].map(id => ({ id }));
  const gate = Promise.withResolvers<void>();
  let active = 0;
  let peak = 0;
  const result = await mapJobs(items, {
    concurrency: 2,
    run: async ({ id }) => {
      peak = Math.max(peak, ++active);
      try {
        if (id === "first") {
          await gate.promise;
        }
        if (id === "second") {
          gate.resolve();
        }
        if (id === "failed") {
          throw new Error("no response");
        }
        return id === "missing" ? undefined : { id: id === "wrong" ? "first" : id };
      } finally {
        active--;
      }
    },
  });

  expect(peak).toBe(2);
  expect(result.complete).toBe(false);
  expect(result.rows.map(row => row.id)).toEqual(items.map(item => item.id));
  expect(result.failures.map(row => row.id)).toEqual(["missing", "wrong", "failed"]);
  expect(mapJobs([items[0], items[0]], { concurrency: 1, run: async () => 1 })).rejects.toThrow("unique");
  expect(mapJobs(items, { concurrency: 0, run: async () => 1 })).rejects.toThrow("concurrency");
});