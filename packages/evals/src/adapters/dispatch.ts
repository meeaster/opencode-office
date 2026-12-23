import { setTimeout as delay } from "node:timers/promises";
import { BudgetStop } from "../core/budget.ts";
import type { spendingLimit } from "../core/budget.ts";
import { providerOf } from "../core/quota.ts";
import { decide, transition } from "../core/dispatch.ts";
import type { Backoff, Kind, Limits, Pool, Request } from "../core/dispatch.ts";

import type { Resources, reservations } from "./resources.ts";

export type Task = Request & {
  resources?: Resources;
  start: () => Promise<void>;
  onCancel?: () => void;
};
export function dispatcher(
  limit: ReturnType<typeof spendingLimit>,
  options: {
    limits: Limits;
    reserve?: ReturnType<typeof reservations>;
    stopped: () => boolean;
    signal?: AbortSignal;
    pressure: () => Array<string>;
    event: (b: Backoff) => void;
    wait?: () => Promise<void>;
  },
) {
  let state: Pool = { limits: options.limits, active: new Map() };
  function halve(model: string) {
    const provider = providerOf(model);
    state = transition(state, { type: "rate", provider });
    options.event({
      at: Date.now(),
      provider,
      reason: "rate_limit",
      limit: state.limits.byProvider[provider],
    });
  }
  async function run(tasks: Array<Task>, kind: Kind) {
    const pending = [...tasks],
      active = new Set<Promise<void>>();
    let error: Error | undefined,
      paused = "";
    try {
      while (pending.length && !error) {
        let choice = decide(state, {
          pending,
          kind,
          pressure: options.pressure(),
          stopped: options.stopped() || !!options.signal?.aborted,
          ...limit.balance(),
        });
        let release: (() => void) | undefined;
        if (choice.action === "dispatch" && options.reserve) {
          const need = pending[choice.index].resources;
          if (!need) {
            throw Error("Missing resource requirements");
          }
          const { provider, second } = choice.reservation;
          const result = options.reserve(
            need,
            provider,
            state.limits.byProvider[provider],
            second ? { provider: second, limit: state.limits.byProvider[second] } : undefined,
          );
          if (typeof result === "string") {
            choice = { action: "pause", reason: result };
          } else {
            release = result;
          }
        }
        if (choice.action === "wait") {
          await Promise.race(active);
          continue;
        }
        if (choice.action === "pause") {
          if (paused !== choice.reason) {
            options.event({ at: Date.now(), provider: null, reason: choice.reason, limit: null });
            paused = choice.reason;
          }
          await Promise.race([
            ...active,
            options.wait?.() ?? delay(2000, undefined, { ref: !active.size }),
          ]);
          continue;
        }
        if (choice.action === "budget_stopped") {
          throw new BudgetStop("Budget stop: next request would exceed the guarded budget.");
        }
        if (choice.action === "unpriced") {
          throw Error("Missing request price");
        }
        if (choice.action !== "dispatch") {
          break;
        }
        paused = "";
        const id = pending.length;
        const [task] = pending.splice(choice.index, 1);
        state = transition(state, { type: "start", id, reservation: choice.reservation });
        const current = Promise.resolve()
          .then(task.start)
          .finally(() => release?.())
          .catch((error_: unknown) => {
            error ??= Error.isError(error_) ? error_ : Error(String(error_));
          })
          .finally(() => {
            state = transition(state, { type: "settle", id });
            active.delete(current);
          });
        active.add(current);
      }
    } finally {
      await Promise.all(active);
      if (options.signal?.aborted) {
        for (const task of pending) {
          task.onCancel?.();
        }
      }
    }
    if (error) {
      throw error;
    }
  }
  return { run, halve };
}
