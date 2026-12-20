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
  const policy = process.env[name] ?? (provider === "opencode-go" ? "none" : "pace");
  if (policy !== "none" && policy !== "pace") {
    throw Error("Expected pace or none for " + name);
  }
  return policy;
}
const day = 86_400_000;
function previousMonth(reset: number) {
  const start = new Date(reset);
  const date = start.getUTCDate();
  start.setUTCDate(1);
  start.setUTCMonth(start.getUTCMonth() - 1);
  const last = new Date(reset);
  last.setUTCDate(0);
  start.setUTCDate(Math.min(date, last.getUTCDate()));
  return start.getTime();
}
export function allowance(w: WindowReading, now: number, points: number, limit = ceiling()) {
  const reset = w.resetsAt;
  if (reservePolicy(w.provider) === "none") {
    return {
      rule: "quota",
      ceilingPercent: 100,
      availablePercent: 100 - w.usedPercent,
      nextFitsAt: w.usedPercent + points <= 100 ? now : reset,
    };
  }
  const start =
    reset === null || w.window === "5h"
      ? null
      : w.window === "weekly"
        ? reset - 7 * day
        : previousMonth(reset);
  const ceilingPercent =
    start === null || reset === null
      ? limit
      : Math.min(100, Math.max(0, (100 * (now - start)) / (reset - start)));
  const availablePercent = Math.max(0, ceilingPercent - w.usedPercent);
  const required = w.usedPercent + points;
  const nextFitsAt =
    required <= ceilingPercent
      ? now
      : reset === null
        ? null
        : start === null
          ? points <= limit
            ? reset
            : null
          : required < 100
            ? Math.ceil(start + ((reset - start) * required) / 100)
            : null;
  return { rule: start === null ? "flat" : "pace", ceilingPercent, availablePercent, nextFitsAt };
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
) {
  const changes = deltas(samples);
  const providers = ["opencode-go", "claude-agent", "openai", "google-ai-plan"].map((provider) => {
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
    const reason = windows.length
      ? null
      : provider === "google-ai-plan"
        ? "no usage signal"
        : provider === "openai"
          ? "no verified Codex signal"
          : provider === "claude-agent"
            ? "no unexpired eval rateLimit"
            : "Go usage unavailable";
    return {
      provider,
      reserve: reservePolicy(provider),
      windows: windows.length ? windows : null,
      reason,
    };
  });
  return {
    limit,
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
export function admission(room: Room) {
  const projected = new Map<string, number>();
  return (work: Array<Workload>, commit = true) => {
    const next = new Map(projected);
    for (const item of work) {
      const { model, role, count } = item;
      const windows = room.providers.find((p) => model.startsWith(p.provider + "/"))?.windows ?? [];
      for (const w of windows) {
        if (w.rule === "quota") {
          continue;
        }
        const key = w.provider + "/" + w.window;
        const rate = w.fits.find((f) => f.model === model && f.role === role)?.percentPerUnit;
        const used =
          (next.get(key) ?? w.usedPercent) +
          (rate === null || rate === undefined ? 1 : rate * count);
        if (used > w.ceilingPercent) {
          return `${w.rule}: ${model} ${w.window}: ${w.usedPercent}% used, projected ${used.toFixed(2)}% exceeds ${w.ceilingPercent.toFixed(2)}%, nextFitsAt=${allowance(w, Date.now(), used - w.usedPercent, room.limit).nextFitsAt}`;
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
