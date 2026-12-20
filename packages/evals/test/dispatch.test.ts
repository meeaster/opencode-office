import { test, expect } from "bun:test";
import { dispatcher } from "../src/adapters/dispatch.ts";
import { decide, transition } from "../src/core/dispatch.ts";
import { spendingLimit, BudgetStop } from "../src/core/budget.ts";
import { summarizeSessionTree } from "../src/core/metrics.ts";
import type { Backoff, Pool } from "../src/core/dispatch.ts";
const normal = {
  limits: { byKind: { judge: 16, review: 4 }, byProvider: { p: 16, other: 16 } },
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
      Array.from({ length: 6 }, () => ({ model: "p/j", reservedUsd: 0.5, start })),
      "judge",
    )
    .catch((error: unknown) => error);
  expect(result).toBeInstanceOf(BudgetStop);
  expect([peak, started, active]).toEqual([2, 3, 0]);
});
test("pressure holds dispatch; a rate signal halves only that provider across stages", async () => {
  let tight = true,
    peak = 0,
    active = 0;
  const events: Array<Backoff> = [];
  const pool = dispatcher(spendingLimit(100), {
    ...normal,
    pressure: () => (tight ? ["memory"] : []),
    wait: async () => {
      expect(active).toBe(0);
      tight = false;
    },
    event: (b) => events.push(b),
  });
  pool.halve("p/j");

  const start = async () => {
    expect(tight).toBe(false);
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
  };
  const tasks = Array.from({ length: 17 }, () => ({ model: "p/j", reservedUsd: 2, start }));
  await pool.run(tasks, "judge");
  expect(peak).toBe(8);
  expect(events).toMatchObject([
    { provider: "p", limit: 8 },
    { provider: null, reason: "memory" },
  ]);
  peak = 0;
  await pool.run(tasks, "review");
  expect(peak).toBe(4);
});
test("quota stops pending work while preserving in-flight completions", async () => {
  let blocked = false,
    completed = 0;
  const pool = dispatcher(spendingLimit(100), { ...normal, stopped: () => blocked });
  await pool.run(
    Array.from({ length: 20 }, () => ({
      model: "p/j",
      reservedUsd: 2,
      start: async () => {
        blocked = true;
        await Promise.resolve();
        completed++;
      },
    })),
    "judge",
  );
  expect(completed).toBe(16);
});

test("decision traces obey budget, independent ceilings and idempotent settlement", () => {
  for (let seed = 1; seed <= 32; seed++) {
    let random = seed;
    const draw = () => {
      random = (Math.imul(random, 1_664_525) + 1_013_904_223) >>> 0;
      return random / 2 ** 32;
    };
    const limits = {
      byKind: { judge: ["p", "other"], review: 1 + (seed % 8) },
      byProvider: { p: 4, other: 3 },
    };
    let state: Pool = { limits, active: new Map() },
      spent = 0;
    for (let id = 0; id < 60; id++) {
      if (draw() < 0.1) {
        state = transition(state, { type: "rate", provider: "p" });
      }
      if (draw() < 0.45 && state.active.size) {
        const [key, reservation] = [...state.active][Math.floor(draw() * state.active.size)];
        spent += reservation.amount * draw();
        const settle = { type: "settle" as const, id: key };
        state = transition(state, settle);
        expect(transition(state, settle)).toEqual(state);
      }
      const pending = [
        { model: "p/j", reservedUsd: 0.1 },
        { model: "other/j", reservedUsd: 0.04 },
      ];
      const pressure = draw() < 0.2 ? ["temp"] : [];
      const choice = decide(state, {
        kind: seed % 2 ? "judge" : "review",
        pending,
        pressure,
        stopped: false,
        budget: 1,
        spent,
      });
      if (choice.action === "dispatch") {
        expect(pressure).toHaveLength(0);
        const p = choice.reservation.provider;
        expect([...state.active.values()].filter((v) => v.provider === p).length).toBeLessThan(
          state.limits.byProvider[p],
        );
        state = transition(state, { type: "start", id, reservation: choice.reservation });
      }
      expect(state.active.size).toBeLessThanOrEqual(seed % 2 ? 7 : limits.byKind.review);
      expect(
        [...state.active.values()].reduce((sum, r) => sum + r.amount, spent),
      ).toBeLessThanOrEqual(1 + 1e-12);
    }
  }
});

test("judge lanes span independent providers without a global ceiling", async () => {
  const limits = { byKind: { review: 1, judge: ["p", "other"] }, byProvider: { p: 16, other: 3 } };
  let active = 0,
    peak = 0;
  const pool = dispatcher(spendingLimit(100), { ...normal, limits });
  await pool.run(
    Array.from({ length: 20 }, (_, i) => ({
      model: i < 17 ? "p/j" : "other/j",
      reservedUsd: 2,
      start: async () => {
        peak = Math.max(peak, ++active);
        await Promise.resolve();
        active--;
      },
    })),
    "judge",
  );
  expect(peak).toBe(19);
});

test("two $0.30 estimates settling at $0.60 cannot jointly spend $1.20 under a $1 cap", async () => {
  const limit = spendingLimit(1);
  let started = 0;
  const task = {
    model: "p/j",
    reservedUsd: 0.6,
    start: async () => {
      started++;
      await Promise.resolve();
      limit.record({ ...summarizeSessionTree([], {}), partial: false, reportedCost: 0.6 });
    },
  };
  const stopped = await dispatcher(limit, normal)
    .run([task, task], "judge")
    .catch((error: unknown) => error);
  expect(stopped).toBeInstanceOf(BudgetStop);
  expect(started).toBe(1);
  expect(limit.balance().spent).toBe(0.6);
});
