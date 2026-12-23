import { join } from "node:path";
import { readFileSync } from "node:fs";
import { readGo, savedSignals, parseWindow } from "./signals.ts";
import { pricingContext } from "./pricing.ts";
import { fits, sampler } from "./machine.ts";
import { listJobs, atomic, files, listRuns, loadRuns } from "./store.ts";
import { reservePolicy, headroom, admission, ReserveStop } from "../core/room.ts";
import type { Projection, Sample, Workload, WindowReading } from "../core/room.ts";
import type { RunSnapshot } from "../core/audit.ts";
import { list, object, positive, text } from "../core/parse.ts";

function time(v: unknown) {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) {
    throw Error("Invalid sample timestamp");
  }
  return v;
}
function history(root: string) {
  const dir = join(root, "runs/.room");
  return files(dir, ".json")
    .map((file): Sample => {
      const row = object(JSON.parse(readFileSync(join(dir, file), "utf8")));
      const work = list(row.work, (v): Workload => {
        const item = object(v);
        if (item.role !== "review" && item.role !== "vote") {
          throw Error("Invalid role");
        }
        return {
          role: item.role,
          model: text(item.model, "model"),
          count: positive(item.count, "count"),
        };
      });
      return {
        work,
        jobId: text(row.jobId, "jobId"),
        startedAt: time(row.startedAt),
        endedAt: time(row.endedAt),
        complete: row.complete === true,
        before: list(row.before, parseWindow),
        after: list(row.after, parseWindow),
      };
    })
    .sort((a, b) => a.startedAt - b.startedAt);
}
function known(runs: ReadonlyArray<RunSnapshot>, samples: Array<Sample>) {
  const models = new Map<string, Workload>();
  function add(model: string, role: Workload["role"]) {
    models.set(model + role, { model, role, count: 1 });
  }
  for (const r of runs) {
    for (const v of r.spec.variants) {
      add(v.model, "review");
      if (v.builder) {
        add(v.builder, "review");
      }
    }
    for (const g of [...r.grades, ...(r.pairs ?? [])]) {
      add(g.judge.model, "vote");
    }
  }
  for (const s of samples) {
    for (const w of s.work) {
      add(w.model, w.role);
    }
  }
  return [...models.values()];
}
export function cachedUsage(read = readGo, now = Date.now) {
  let cache: { expires: number; reading: ReturnType<typeof readGo> } | undefined;
  return () => {
    const at = now();
    if (!cache || at >= cache.expires) {
      cache = { expires: at + 60_000, reading: read() };
    }
    return cache.reading;
  };
}
async function snapshot(root: string, usage = readGo) {
  return [...(await usage()), ...savedSignals(root)];
}
const machineSample = sampler();
export async function roomReport(
  root: string,
  runs = loadRuns(root, listRuns(root)),
  usage = readGo,
) {
  const samples = history(root);
  const room = headroom(
    await snapshot(root, usage),
    samples,
    known(runs, samples),
    Date.now(),
    undefined,
    pricingContext().subscriptions,
  );
  return { ...room, machine: machineReport(root) };
}
export function machineReport(root: string) {
  const s = machineSample(),
    jobs = listJobs(root);
  return { ...s, fits: fits(s, [...jobs.running, ...jobs.recent]) };
}
export async function trackRoom(root: string, runs: ReadonlyArray<RunSnapshot>) {
  const samples = history(root),
    models = known(runs, samples),
    startedAt = Date.now(),
    before = await snapshot(root);
  const work: Array<Workload> = [];
  let current = before;
  let reading: ReturnType<typeof readGo> | undefined;
  const { subscriptions } = pricingContext();
  const room = headroom(before, samples, models, startedAt, undefined, subscriptions);
  const projections: Array<Projection> = [];
  return {
    room,
    async start(model: string, role: Workload["role"], count: number) {
      const provider = model.split("/")[0];
      if (!["opencode-go", "claude-agent", "openai"].includes(provider)) {
        return;
      }
      const updated =
        provider === "opencode-go"
          ? reservePolicy(provider) === "none"
            ? []
            : await (reading ??= readGo().finally(() => {
                reading = undefined;
              }))
          : savedSignals(root);
      if (
        provider === "opencode-go" &&
        reservePolicy(provider) === "daily" &&
        updated.length !== 3
      ) {
        throw new ReserveStop("Go allowance unavailable");
      }
      current = [
        ...current.filter(
          (w) => !updated.some((v) => w.provider === v.provider && w.window === v.window),
        ),
        ...updated,
      ];
      const item = { model, role, count };
      const now = Date.now();
      const guard = admission(
        headroom(current, samples, models, now, undefined, subscriptions),
        projections,
      );
      const stop = guard([item]);
      if (stop) {
        throw new ReserveStop(stop);
      }
      const existing = work.find((w) => w.model === model && w.role === role);
      if (existing) {
        existing.count += count;
      } else {
        work.push({ ...item });
      }
      const projection: Projection = { item, settledAt: null };
      projections.push(projection);
      return {
        [Symbol.dispose]() {
          projection.settledAt = Date.now();
        },
      };
    },
    async finish(complete: boolean, jobId?: string) {
      if (!jobId) {
        return;
      }
      const after: Array<WindowReading> = await snapshot(root);
      const sample: Sample = {
        before,
        after,
        work,
        jobId,
        startedAt,
        endedAt: Date.now(),
        complete,
      };
      atomic(join(root, "runs/.room", jobId + ".json"), JSON.stringify(sample));
    },
  };
}
