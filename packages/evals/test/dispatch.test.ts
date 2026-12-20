import { test, expect } from "bun:test";
import { dispatcher } from "../src/core/dispatch.ts";
import { spendingLimit, BudgetStop } from "../src/core/increment.ts";
import { summarizeSessionTree } from "../src/core/metrics.ts";
import type { Backoff } from "../src/adapters/machine.ts";
const normal = {
  capacity: () => 16,
  pressure: () => [],
  stopped: () => false,
  event: (_b: Backoff) => {},
};
test("parallel reservations include the guard, settle actual usage and drain before a budget stop", async () => {
  const limit = spendingLimit(1),
    pool = dispatcher(limit, normal);
  let active = 0,
    peak = 0,
    started = 0;
  const start = async () => {
    started++;
    peak = Math.max(++active, peak);
    await Promise.resolve();
    active--;
    limit.record({ ...summarizeSessionTree([], {}), partial: false, estimatedCost: 0.25 });
  };
  const result = await pool
    .run(
      Array.from({ length: 6 }, () => ({ model: "p/j", usd: 0.25, start })),
      16,
    )
    .catch((error: unknown) => error);
  expect(result).toBeInstanceOf(BudgetStop);
  expect([peak, started, active]).toEqual([3, 3, 0]);
});
test("pressure holds dispatch; a rate signal halves only that provider across stages", async () => {
  let tight = true,
    peak = 0,
    active = 0;
  const events: Array<Backoff> = [];
  const pool = dispatcher(spendingLimit(null), {
    ...normal,
    pressure: () => (tight ? ["memory"] : []),
    wait: async () => {
      expect(active).toBe(0);
      tight = false;
    },
    event: (b) => events.push(b),
  });
  pool.halve("p/j");
  expect(pool.cap("other")).toBe(16);
  const start = async () => {
    expect(tight).toBe(false);
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
  };
  const tasks = Array.from({ length: 17 }, () => ({ model: "p/j", usd: null, start }));
  await pool.run(tasks, 16);
  expect(peak).toBe(8);
  expect(events).toMatchObject([
    { provider: "p", limit: 8 },
    { provider: null, reason: "memory" },
  ]);
  peak = 0;
  await pool.run(tasks, 4);
  expect(peak).toBe(4);
});
test("quota stops pending work while preserving in-flight completions", async () => {
  let blocked = false,
    completed = 0;
  const pool = dispatcher(spendingLimit(null), { ...normal, stopped: () => blocked });
  await pool.run(
    Array.from({ length: 20 }, () => ({
      model: "p/j",
      usd: null,
      start: async () => {
        blocked = true;
        await Promise.resolve();
        completed++;
      },
    })),
    16,
  );
  expect(completed).toBe(16);
});
