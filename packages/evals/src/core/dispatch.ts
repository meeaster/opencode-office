import { providerName } from "./model-name.ts";
import { providerOf } from "./quota.ts";
import type { Balance } from "./budget.ts";
import { admission } from "./budget.ts";

export type Kind = "review" | "judge";
export type Limits = {
  byKind: { review: number; judge: number | Array<string> };
  byProvider: Record<string, number>;
};
export type Backoff = { at: number; reason: string; provider: string | null; limit: number | null };
export type Request = { builder?: string; model: string; reservedUsd: number | null };
type Reservation = { second?: string; provider: string; amount: number };
export type Pool = { limits: Limits; active: ReadonlyMap<number, Reservation> };
type Event =
  | { type: "rate"; provider: string }
  | { type: "settle"; id: number }
  | { type: "start"; id: number; reservation: Reservation };
export function transition(state: Pool, event: Event): Pool {
  if (event.type === "rate") {
    const { provider } = event,
      { limits } = state;
    return {
      ...state,
      limits: {
        ...limits,
        byProvider: {
          ...limits.byProvider,
          [provider]: Math.max(1, Math.floor(limits.byProvider[provider] / 2)),
        },
      },
    };
  }
  const active = new Map(state.active);
  if (event.type === "start") {
    active.set(event.id, event.reservation);
  } else {
    active.delete(event.id);
  }
  return { ...state, active };
}
export type Decision =
  | { action: "wait" | "done" | "budget_stopped" | "quota_stopped" | "unpriced" }
  | { action: "pause"; reason: string }
  | { action: "dispatch"; index: number; reservation: Reservation };
export function decide(
  state: Pool,
  input: Balance & {
    pending: ReadonlyArray<Request>;
    kind: Kind;
    pressure: Array<string>;
    stopped: boolean;
  },
): Decision {
  const { pending, kind, pressure, stopped } = input;
  if (stopped) {
    return { action: "quota_stopped" };
  }
  if (!pending.length) {
    return { action: "done" };
  }
  const ceiling = state.limits.byKind[kind];
  if (typeof ceiling === "number" && state.active.size >= ceiling) {
    return { action: "wait" };
  }
  if (pressure.length) {
    return { action: "pause", reason: pressure.join(", ") };
  }
  const counts = new Map<string, number>();
  let reserved = 0;
  for (const { provider, amount, second } of state.active.values()) {
    counts.set(provider, (counts.get(provider) ?? 0) + 1);
    if (second) {
      counts.set(second, (counts.get(second) ?? 0) + 1);
    }
    reserved += amount;
  }
  for (const [index, task] of pending.entries()) {
    const provider = providerOf(task.model),
      cap = state.limits.byProvider[provider];
    if (!cap) {
      throw Error("Missing provider limit");
    }
    const second =
      task.builder && providerOf(task.builder) !== provider ? providerOf(task.builder) : undefined;
    if (second && !state.limits.byProvider[second]) {
      throw Error("Missing builder provider limit");
    }
    if (
      (counts.get(provider) ?? 0) >= cap ||
      (second && (counts.get(second) ?? 0) >= state.limits.byProvider[second])
    ) {
      continue;
    }
    const amount = admission(input, reserved, task.reservedUsd);
    if (typeof amount === "string") {
      return { action: amount === "budget_stopped" && state.active.size ? "wait" : amount };
    }
    return {
      action: "dispatch",
      index,
      reservation: second ? { amount, provider, second } : { amount, provider },
    };
  }
  return { action: "wait" };
}
export function effective(
  limits: Limits,
  events: ReadonlyArray<Backoff>,
  running: { judge: ReadonlyArray<{ model: string }>; review: ReadonlyArray<{ model: string }> },
) {
  const all = [...running.review, ...running.judge];
  const current = (p: string) =>
    events.findLast((b) => b.provider === p)?.limit ?? limits.byProvider[p];
  const capacity = (k: Kind, live: boolean) => {
    const setting = limits.byKind[k];
    return typeof setting === "number"
      ? setting
      : setting.reduce((n, p) => n + (live ? current(p) : limits.byProvider[p]), 0);
  };
  const kind = (k: Kind) => ({
    configured: capacity(k, false),
    current: capacity(k, true),
    running: running[k].length,
  });
  return {
    byKind: { judge: kind("judge"), review: kind("review") },
    byProvider: Object.fromEntries(
      Object.entries(limits.byProvider).map(([p, configured]) => [
        p,
        {
          displayName: providerName(p),
          configured,
          current: current(p),
          running: all.filter((v) => providerOf(v.model) === p).length,
        },
      ]),
    ),
  };
}
