import { providerName } from "./model-name.ts";
export type WindowReading = {
  provider: "opencode-go" | "claude-agent" | "openai";
  window: "5h" | "weekly" | "monthly";
  usedPercent: number;
  resetsAt: number | null;
  observedAt: number;
  source: "go.usage" | "native.rateLimit" | "codex.rate_limits" | "x-codex";
};

export type Workload = { model: string; role: "review" | "vote"; count: number };
export type Sample = {
  jobId: string;
  startedAt: number;
  endedAt: number;
  before: Array<WindowReading>;
  after: Array<WindowReading>;
  work: Array<Workload>;
  complete: boolean;
};
export function ceiling() {
  const value = Number(process.env.OFFICE_EVALS_ROOM_LIMIT ?? 70);
  if (!Number.isFinite(value) || value <= 0 || value > 100) {
    throw Error("Expected OFFICE_EVALS_ROOM_LIMIT in (0,100]");
  }
  return value;
}
export function reservePolicy(provider: string) {
  const name = "OFFICE_EVALS_RESERVE_" + provider.toUpperCase().replaceAll("-", "_");
  const policy = process.env[name] ?? "daily";
  if (policy !== "none" && policy !== "daily") {
    throw Error("Expected daily or none for " + name);
  }
  return policy;
}
const day = 86_400_000;
export function allowance(w: WindowReading, now: number, points: number, limit = ceiling()) {
  const reset = w.resetsAt;
  const required = w.usedPercent + points;
  if (reservePolicy(w.provider) === "none") {
    return {
      rule: "quota",
      ceilingPercent: 100,
      availablePercent: 100 - w.usedPercent,
      nextStepAt: null,
      nextFitsAt: required <= 100 ? now : reset,
    };
  }
  if (reset === null || w.window === "5h") {
    return {
      rule: "flat",
      ceilingPercent: limit,
      availablePercent: Math.max(0, limit - w.usedPercent),
      nextStepAt: null,
      nextFitsAt: required <= limit ? now : points <= limit ? reset : null,
    };
  }
  const days = w.window === "weekly" ? 7 : 30;
  const start = reset - days * day;
  const k = Math.min(days, Math.max(1, Math.floor((now - start) / day) + 1));
  const ceilingPercent = (100 * k) / days;
  const nextStepAt = k < days ? start + k * day : null;
  // Use the same comparison as admission, including exact fractional boundaries.
  let fitDay = k;
  while (fitDay <= days && (100 * fitDay) / days < required) {
    fitDay++;
  }
  const nextFitsAt = fitDay === k ? now : fitDay <= days ? start + (fitDay - 1) * day : null;
  return {
    rule: "daily",
    ceilingPercent,
    availablePercent: Math.max(0, ceilingPercent - w.usedPercent),
    nextStepAt,
    nextFitsAt,
  };
}
export function deltas(samples: Array<Sample>) {
  return samples.flatMap((s, i) =>
    s.after.flatMap((end) => {
      const same = (w: WindowReading) => w.provider === end.provider && w.window === end.window;
      const start = s.before.find(same);
      const prior = samples
        .slice(0, i)
        .reverse()
        .flatMap((a) => a.after)
        .find(same);
      const work = s.work.filter((w) => w.model.startsWith(end.provider + "/"));
      const delta = start ? end.usedPercent - start.usedPercent : null;
      const overlap = samples.some(
        (other) =>
          other !== s &&
          other.startedAt < s.endedAt &&
          other.endedAt > s.startedAt &&
          other.work.some((w) => w.model.startsWith(end.provider + "/")),
      );
      const outside =
        prior &&
        start &&
        prior.resetsAt === start.resetsAt &&
        prior.usedPercent !== start.usedPercent;
      const status = !start
        ? "insufficient"
        : start.resetsAt === null || start.resetsAt !== end.resetsAt || start.resetsAt <= s.endedAt
          ? "reset"
          : overlap ||
              outside ||
              start.observedAt < s.startedAt - 60_000 ||
              end.observedAt < s.startedAt ||
              end.observedAt > s.endedAt ||
              (!work.length && delta !== 0)
            ? "contaminated"
            : !s.complete || work.length !== 1
              ? "insufficient"
              : delta === 0
                ? "rounded"
                : delta === null || delta < 0
                  ? "contaminated"
                  : "usable";
      return [{ jobId: s.jobId, provider: end.provider, window: end.window, delta, status, work }];
    }),
  );
}
export function headroom(
  readings: Array<WindowReading>,
  samples: Array<Sample>,
  models: Array<Workload>,
  now: number,
  limit = ceiling(),
  subscriptions: ReadonlySet<string> = new Set(),
) {
  const changes = deltas(samples);
  const providers = [...new Set([...readings.map((w) => w.provider), ...subscriptions])].map(
    (provider) => {
      const windows = readings
        .values()
        .filter((w) => w.provider === provider && (w.resetsAt === null || w.resetsAt > now))
        .map((w) => {
          const info = allowance(w, now, 1, limit);
          const { availablePercent } = info;
          const fits = models
            .values()
            .filter((m) => m.model.startsWith(provider + "/"))
            .map(({ model, role }) => {
              const rates = changes.flatMap((c) =>
                c.provider === provider &&
                c.window === w.window &&
                c.status === "usable" &&
                c.work[0].model === model &&
                c.work[0].role === role &&
                c.delta !== null
                  ? [(c.delta + 1) / c.work[0].count]
                  : [],
              );
              const percentPerUnit = rates.length >= 3 ? Math.max(...rates) : null;
              return {
                model,
                role,
                jobs: rates.length,
                status: percentPerUnit ? "estimated" : "insufficient",
                percentPerUnit,
                nextFitsAt: allowance(w, now, percentPerUnit ?? 1, limit).nextFitsAt,
                count: percentPerUnit ? Math.floor(availablePercent / percentPerUnit) : null,
              };
            })
            .toArray();
          return { ...w, ...info, remainingPercent: 100 - w.usedPercent, availablePercent, fits };
        })
        .toArray();
      const reason = windows.length ? null : "No current usage signal";
      return {
        provider,
        displayName: providerName(provider),
        reserve: reservePolicy(provider),
        windows: windows.length ? windows : null,
        reason,
      };
    },
  );
  return {
    limit,
    asOf: now,
    providers,
    latest: samples.at(-1) ?? null,
    deltas: changes.filter((d) => d.jobId === samples.at(-1)?.jobId),
  };
}
export type Room = ReturnType<typeof headroom>;
export class ReserveStop extends Error {
  readonly name = "ReserveStop";
  static is(error: unknown) {
    return Error.isError(error) && error.name === "ReserveStop";
  }
}
export type Projection = { item: Workload; settledAt: number | null };
export function admission(room: Room, prior: ReadonlyArray<Projection> = []) {
  const projected = new Map<string, number>();
  function usage(item: Workload, w: NonNullable<Room["providers"][number]["windows"]>[number]) {
    const rate = w.fits.find((f) => f.model === item.model && f.role === item.role)?.percentPerUnit;
    return rate === null || rate === undefined ? 1 : rate * item.count;
  }
  for (const p of room.providers) {
    for (const w of p.windows ?? []) {
      const active = prior.filter(
        (r) =>
          r.item.model.startsWith(p.provider + "/") &&
          (r.settledAt === null || r.settledAt >= w.observedAt),
      );
      projected.set(
        p.provider + "/" + w.window,
        active.reduce((n, r) => n + usage(r.item, w), w.usedPercent),
      );
    }
  }
  return (work: Array<Workload>, commit = true, now = room.asOf) => {
    const next = new Map(projected);
    for (const item of work) {
      const { model } = item;
      const windows = room.providers.find((p) => model.startsWith(p.provider + "/"))?.windows ?? [];
      for (const w of windows) {
        if (w.rule === "quota") {
          continue;
        }
        const key = w.provider + "/" + w.window;
        const used = (next.get(key) ?? w.usedPercent) + usage(item, w);
        const forecast = allowance(w, now, used - w.usedPercent, room.limit);
        if (used > forecast.ceilingPercent) {
          return `${w.rule}: ${model} ${w.window}: ${w.usedPercent}% used, projected ${used.toFixed(2)}% exceeds ${forecast.ceilingPercent.toFixed(2)}%, nextStepAt=${forecast.nextStepAt}, nextFitsAt=${forecast.nextFitsAt}`;
        }
        next.set(key, used);
      }
    }
    if (commit) {
      for (const [k, v] of next) {
        projected.set(k, v);
      }
    }
    return null;
  };
}
