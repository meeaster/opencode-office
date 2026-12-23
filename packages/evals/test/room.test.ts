import { allowance, headroom, admission, deltas } from "../src/core/room.ts";
import type { Sample, WindowReading } from "../src/core/room.ts";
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
    db.run("CREATE TABLE session_v2(id,parent_id)");
    db.run("INSERT INTO session_v2 VALUES ('eval',NULL),('child','eval'),('other',NULL)");
    for (const [i, session] of ["eval", "child", "other"].entries()) {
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
    captureWindows(office, "claude-agent", office, path, "other");
    captureWindows(office, "claude-agent", office, path, "eval");
    expect(savedSignals(join(office, "evals"))).toEqual(claudeWindows(path, "other"));
  } finally {
    rmSync(office, { recursive: true, force: true });
  }
});

const window = (usedPercent: number, observedAt: number): WindowReading => ({
  provider: "openai",
  window: "5h",
  observedAt,
  resetsAt: 1000,
  usedPercent,
  source: "x-codex",
});
test("learning excludes rounded, reset, mixed and outside movement; conservative capacity honors all windows", () => {
  const item = { model: "openai/m#high", role: "vote" as const, count: 4 };
  const sample = (i: number, a: number, b: number): Sample => ({
    jobId: String(i),
    work: [item],
    startedAt: i * 10,
    endedAt: i * 10 + 5,
    before: [window(a, i * 10)],
    after: [window(b, i * 10 + 5)],
    complete: true,
  });
  const jobs = [sample(1, 1, 2), sample(2, 2, 3), sample(3, 3, 3), sample(4, 7, 8)];
  expect(deltas(jobs).map((d) => d.status)).toEqual([
    "usable",
    "usable",
    "rounded",
    "contaminated",
  ]);
  expect(
    headroom([window(10, 50)], jobs, [item], 51).providers[0].windows?.[0].fits[0].count,
  ).toBeNull();
  jobs.push(sample(5, 8, 9));
  const report = headroom(
    [window(60, 60), { ...window(69, 60), window: "weekly", resetsAt: null }],
    jobs,
    [item],
    61,
  );
  expect(report.providers[0].windows?.[0].fits[0]).toMatchObject({ count: 20, jobs: 3 });
  const check = admission(report);
  expect(check([item])).toBeNull();
  expect(check([item])).toContain("weekly");
  const reset = sample(6, 9, 1);
  reset.after[0].resetsAt = 2000;
  expect(deltas([reset])[0].status).toBe("reset");
  const mixed = sample(7, 1, 2);
  mixed.work.push({ ...item, role: "review" });
  expect(deltas([mixed])[0].status).toBe("insufficient");
  expect(headroom([window(68, 60)], jobs, [item], 1001).providers[0].windows).toBeNull();
});

test("daily shares roll forward at the reset hour and stop rising on the last day", () => {
  const day = 86_400_000,
    start = Date.UTC(2026, 1, 22, 23, 29, 9),
    reset = start + 7 * day;
  const weekly = { ...window(8, start), window: "weekly" as const, resetsAt: reset };
  const first = allowance(weekly, start, 1);
  expect(first).toMatchObject({ rule: "daily", nextStepAt: start + day, nextFitsAt: start });
  expect(first.ceilingPercent).toBeCloseTo(14.286);
  expect(first.availablePercent).toBeCloseTo(6.286);
  expect(allowance(weekly, start + day - 1, 1).ceilingPercent).toBe(100 / 7);
  for (const now of [start + day, start + day + 1]) {
    expect(allowance(weekly, now, 1)).toMatchObject({
      ceilingPercent: 200 / 7,
      nextStepAt: start + 2 * day,
    });
  }
  expect(allowance(weekly, reset - day, 1)).toMatchObject({
    ceilingPercent: 100,
    nextStepAt: null,
  });
  expect(allowance(weekly, start, 92).nextFitsAt).toBe(reset - day);
  expect(allowance(weekly, start, 93).nextFitsAt).toBeNull();
  expect(allowance({ ...weekly, window: "monthly" }, reset - 30 * day, 1)).toMatchObject({
    ceilingPercent: 100 / 30,
    nextStepAt: reset - 29 * day,
  });
  expect(allowance({ ...weekly, window: "monthly" }, reset - 16 * day, 1).ceilingPercent).toBe(50);
  expect(allowance({ ...weekly, usedPercent: 86, resetsAt: null }, start, 1)).toMatchObject({
    rule: "flat",
    ceilingPercent: 70,
    nextStepAt: null,
    nextFitsAt: null,
  });
  expect(allowance({ ...weekly, usedPercent: 86, window: "5h" }, start, 1)).toMatchObject({
    rule: "flat",
    ceilingPercent: 70,
    nextStepAt: null,
    nextFitsAt: reset,
  });
});
test("dispatch refreshes a daily step without forgetting projected work", () => {
  const day = 86_400_000,
    start = Date.UTC(2026, 1, 22, 23, 29, 9);
  const weekly = { ...window(13, start), window: "weekly" as const, resetsAt: start + 7 * day };
  const report = headroom([weekly], [], [], start);
  const guard = admission(report),
    work = [{ model: "openai/a", role: "vote" as const, count: 1 }];
  expect(guard(work)).toBeNull();
  expect(guard(work)).toContain("daily:");
  expect(guard(work)).toContain(`nextFitsAt=${start + day}`);
  expect(guard(work, true, start + day)).toBeNull();
  expect(guard(Array(14).fill(work[0]), true, start + day)).toContain("daily:");
});
test("Configured Go has no reserve on any window, including just after reset", () => {
  const windows = (["5h", "weekly", "monthly"] as const).map((name) => ({
    ...window(99, 1),
    provider: "opencode-go" as const,
    window: name,
    source: "go.usage" as const,
  }));
  const previous = process.env.OFFICE_EVALS_RESERVE_OPENCODE_GO;
  try {
    delete process.env.OFFICE_EVALS_RESERVE_OPENCODE_GO;
    expect(headroom(windows, [], [], 2).providers[0].reserve).toBe("daily");
    process.env.OFFICE_EVALS_RESERVE_OPENCODE_GO = "none";
    const report = headroom(windows, [], [], 2, 70, new Set(["another"]));
    expect(report.providers[1]).toMatchObject({
      provider: "another",
      reserve: "daily",
      windows: null,
    });
    expect(report.providers[0].displayName).toBe("OpenCode Go");
    expect(report.providers[0].reserve).toBe("none");
    expect(report.providers[0].windows?.map((w) => w.ceilingPercent)).toEqual([100, 100, 100]);
    expect(
      admission(report)([1, 2].map(() => ({ model: "opencode-go/m", role: "vote", count: 1 }))),
    ).toBeNull();
  } finally {
    if (previous === undefined) {
      delete process.env.OFFICE_EVALS_RESERVE_OPENCODE_GO;
    } else {
      process.env.OFFICE_EVALS_RESERVE_OPENCODE_GO = previous;
    }
  }
});

test("refresh retains in-flight and not-yet-observed settlements per window", () => {
  const item = { model: "openai/m", role: "vote" as const, count: 1 };
  const room = headroom([window(69, 50)], [], [item], 51, 70);
  expect(admission(room, [{ item, settledAt: null }])([item])).toContain("5h");
  expect(admission(room, [{ item, settledAt: 51 }])([item])).toContain("5h");
  expect(admission(room, [{ item, settledAt: 49 }])([item])).toBeNull();
});
