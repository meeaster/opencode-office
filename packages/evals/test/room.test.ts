import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { goWindows, claudeWindows, captureWindows, savedSignals } from "../src/adapters/signals.ts";

test("Go selects only allowance counters; Claude selects latest native window per eval session before cleanup", () => {
  const resetsAt = "2027-01-01T00:00:00Z";
  expect(
    goWindows(
      {
        usage: {
          rolling: { percent: 0, resetsAt },
          weekly: { percent: 90, resetsAt, status: "rate-limited" },
          monthly: { percent: -1, resetsAt },
        },
      },
      42,
    ),
  ).toEqual(
    [0, 100].map((usedPercent, i) => ({
      provider: "opencode-go",
      source: "go.usage",
      window: i ? "weekly" : "5h",
      observedAt: 42,
      resetsAt: Date.parse(resetsAt),
      usedPercent,
    })),
  );
  const office = mkdtempSync(join(tmpdir(), "signals-")),
    path = join(office, "db");
  try {
    const db = new Database(path);
    db.run("CREATE TABLE session_message(session_id,type,data,time_updated)");
    for (const [i, session] of ["eval", "eval", "other"].entries()) {
      db.run("INSERT INTO session_message VALUES (?,'assistant',?,?)", [
        session,
        JSON.stringify({
          native: {
            "claude-agent": {
              rateLimit: { unifiedWindows: { five_hour: { utilization: i / 10, resetsAt: 123 } } },
            },
          },
          extra: "private",
        }),
        i,
      ]);
    }
    db.close();
    const windows = claudeWindows(path, "eval");
    expect(windows).toEqual([
      {
        provider: "claude-agent",
        window: "5h",
        source: "native.rateLimit",
        observedAt: 1,
        resetsAt: 123_000,
        usedPercent: 10,
      },
    ]);
    captureWindows(office, "claude-agent", office, path, "eval");
    expect(savedSignals(join(office, "evals"))).toEqual(windows);
  } finally {
    rmSync(office, { recursive: true, force: true });
  }
});
