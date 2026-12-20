import { providerOf } from "./quota.ts";
import { requestGuard } from "./increment.ts";

export type Kind = "review" | "judge";
export type Limits = {
  byKind: { review: number; judge: number | Array<string> };
  byProvider: Record<string, number>;
};
export type Backoff = { at: number; reason: string; provider: string | null; limit: number | null };
export type Request = { model: string; usd: number | null };
type Reservation = { provider: string; amount: number };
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
  input: {
    pending: ReadonlyArray<Request>;
    kind: Kind;
    pressure: Array<string>;
    stopped: boolean;
    budget: number | null;
    spent: number;
  },
): Decision {
  const { pending, kind, pressure, stopped, budget, spent } = input;
  if (stopped) {
    return { action: "quota_stopped" };
  }
  if (!pending.length) {
    return { action: "done" };
  }
  if (kind === "review" && state.active.size >= state.limits.byKind.review) {
    return { action: "wait" };
  }
  if (pressure.length) {
    return { action: "pause", reason: pressure.join(", ") };
  }
  const counts = new Map<string, number>();
  let reserved = 0;
  for (const { provider, amount } of state.active.values()) {
    counts.set(provider, (counts.get(provider) ?? 0) + 1);
    reserved += amount;
  }
  for (const [index, task] of pending.entries()) {
    const provider = providerOf(task.model),
      cap = state.limits.byProvider[provider];
    if (!cap) {
      throw Error("Missing provider limit");
    }
    if ((counts.get(provider) ?? 0) >= cap) {
      continue;
    }
    if (budget !== null && (!task.usd || task.usd < 0 || !Number.isFinite(task.usd))) {
      return { action: "unpriced" };
    }
    const amount = budget === null ? 0 : (task.usd ?? 0) * requestGuard;
    if (budget !== null && spent + reserved + amount > budget + 1e-12) {
      return { action: state.active.size ? "wait" : "budget_stopped" };
    }
    return { action: "dispatch", index, reservation: { amount, provider } };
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
          configured,
          current: current(p),
          running: all.filter((v) => providerOf(v.model) === p).length,
        },
      ]),
    ),
  };
}
