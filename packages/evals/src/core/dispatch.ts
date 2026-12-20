import { setTimeout as delay } from "node:timers/promises";
import { BudgetStop } from "./increment.ts";
import type { spendingLimit } from "./increment.ts";
import { providerOf } from "./quota.ts";
import type { Backoff } from "../adapters/machine.ts";

export type Task = { model: string; usd: number | null; start: () => Promise<void> };
export function dispatcher(
  limit: ReturnType<typeof spendingLimit>,
  options: {
    capacity: (provider: string) => number;
    stopped: () => boolean;
    pressure: () => Array<string>;
    event: (b: Backoff) => void;
    wait?: () => Promise<void>;
  },
) {
  const caps = new Map<string, number>();
  const cap = (provider: string) => caps.get(provider) ?? options.capacity(provider);
  function halve(model: string) {
    const provider = providerOf(model),
      next = Math.max(1, Math.floor(cap(provider) / 2));
    caps.set(provider, next);
    options.event({ at: Date.now(), provider, reason: "rate_limit", limit: next });
  }
  async function run(tasks: Array<Task>, workers: number) {
    const pending = [...tasks],
      active = new Set<Promise<void>>(),
      counts = new Map<string, number>();
    let error: Error | undefined,
      paused = false;
    try {
      while (pending.length && !options.stopped() && !error) {
        const index = pending.findIndex((t) => {
          const p = providerOf(t.model);
          return (counts.get(p) ?? 0) < cap(p);
        });
        if (index < 0 || active.size >= workers) {
          await Promise.race(active);
          continue;
        }
        const pressure = options.pressure();
        if (pressure.length) {
          if (!paused) {
            options.event({
              at: Date.now(),
              provider: null,
              reason: pressure.join(", "),
              limit: null,
            });
            paused = true;
          }
          await (options.wait?.() ?? delay(2000));
          continue;
        }
        paused = false;
        const task = pending[index],
          provider = providerOf(task.model);
        let release: () => void;
        try {
          release = limit.reserve(task.usd);
        } catch (error_) {
          if (!BudgetStop.is(error_) || !active.size) {
            throw error_;
          }
          await Promise.race(active);
          continue;
        }
        pending.splice(index, 1);
        counts.set(provider, (counts.get(provider) ?? 0) + 1);
        const current = Promise.resolve()
          .then(task.start)
          .catch((error_: unknown) => {
            error ??= Error.isError(error_) ? error_ : Error(String(error_));
          })
          .finally(() => {
            release();
            active.delete(current);
            counts.set(provider, (counts.get(provider) ?? 1) - 1);
          });
        active.add(current);
      }
    } finally {
      await Promise.all(active);
    }
    if (error) {
      throw error;
    }
  }
  return { run, halve, cap };
}
