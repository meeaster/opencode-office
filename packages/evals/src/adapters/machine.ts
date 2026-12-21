import { availableParallelism, loadavg } from "node:os";
import { existsSync, readFileSync, readdirSync, statfsSync } from "node:fs";

import type { Job } from "../core/jobs.ts";
import { providerOf } from "../core/quota.ts";
export type Footprint = { peakRssBytes: number; cpuSeconds: number; diskBytes: number };

function setting(key: string, fallback: number) {
  const n = Number(process.env["OFFICE_EVALS_" + key] ?? fallback);
  if (!Number.isSafeInteger(n) || n < 1) {
    throw Error("Invalid OFFICE_EVALS_" + key);
  }
  return n;
}
export const reviewLimit = () => setting("REVIEW_CONCURRENCY", 4);
export const providerLimit = (provider: string) =>
  setting("PROVIDER_" + provider.replaceAll("-", "_").toUpperCase() + "_CONCURRENCY", 16);
function free(path: string) {
  const fs = statfsSync(path);
  return fs.bavail * fs.bsize;
}
function cpu() {
  const times = readFileSync("/proc/stat", "utf8")
    .split("\n")[0]
    .trim()
    .split(/\s+/)
    .slice(1, 9)
    .map(Number);
  return { total: times.reduce((a, b) => a + b, 0), idle: times[3] + times[4] };
}
export function sampler() {
  let last = cpu();
  return () => {
    const now = cpu(),
      delta = now.total - last.total;
    const cpuPercent =
      delta > 0 ? Math.max(0, Math.min(100, 100 * (1 - (now.idle - last.idle) / delta))) : null;
    if (delta > 0) {
      last = now;
    }
    const mem = readFileSync("/proc/meminfo", "utf8");
    const totalMemoryBytes = Number(/MemTotal:\s+(\d+)/.exec(mem)?.[1]) * 1024;
    const availableMemoryBytes = Number(/MemAvailable:\s+(\d+)/.exec(mem)?.[1]) * 1024;
    if (!totalMemoryBytes || !Number.isFinite(availableMemoryBytes)) {
      throw Error("Machine memory unavailable");
    }
    const memoryFloorBytes = setting("MEMORY_FLOOR_MIB", 1536) * 1_048_576,
      diskFloorBytes = setting("DISK_FLOOR_MIB", 512) * 1_048_576;
    const temp = "/tmp/opencode",
      worktree = temp + "/evals";
    const tempFreeBytes = free(existsSync(temp) ? temp : "/tmp"),
      worktreeFreeBytes = existsSync(worktree) ? free(worktree) : tempFreeBytes;
    const pressure = [];
    if (availableMemoryBytes < memoryFloorBytes) {
      pressure.push("memory");
    }
    if (tempFreeBytes < diskFloorBytes) {
      pressure.push("temp");
    }
    if (worktreeFreeBytes < diskFloorBytes) {
      pressure.push("worktree");
    }
    return {
      sampledAt: Date.now(),
      cores: availableParallelism(),
      cpuPercent,
      load1: loadavg()[0],
      totalMemoryBytes,
      availableMemoryBytes,
      tempFreeBytes,
      worktreeFreeBytes,
      memoryFloorBytes,
      diskFloorBytes,
      pressure,
    };
  };
}
type Sample = ReturnType<ReturnType<typeof sampler>>;
export type Peaks = {
  samples: number;
  cpuPercent: number | null;
  load1: number;
  minAvailableMemoryBytes: number;
  minTempFreeBytes: number;
  minWorktreeFreeBytes: number;
  memoryUsedBytes: number;
  tempUsedBytes: number;
  worktreeUsedBytes: number;
};
export function peaks(first: Sample, s: Sample, p?: Peaks | null): Peaks {
  const minAvailableMemoryBytes = Math.min(
    p?.minAvailableMemoryBytes ?? Infinity,
    s.availableMemoryBytes,
  );
  const minTempFreeBytes = Math.min(p?.minTempFreeBytes ?? Infinity, s.tempFreeBytes);
  const minWorktreeFreeBytes = Math.min(p?.minWorktreeFreeBytes ?? Infinity, s.worktreeFreeBytes);
  return {
    samples: (p?.samples ?? 0) + 1,
    cpuPercent:
      s.cpuPercent === null ? (p?.cpuPercent ?? null) : Math.max(p?.cpuPercent ?? 0, s.cpuPercent),
    load1: Math.max(p?.load1 ?? 0, s.load1),
    minAvailableMemoryBytes,
    minTempFreeBytes,
    minWorktreeFreeBytes,
    memoryUsedBytes: first.availableMemoryBytes - minAvailableMemoryBytes,
    tempUsedBytes: first.tempFreeBytes - minTempFreeBytes,
    worktreeUsedBytes: first.worktreeFreeBytes - minWorktreeFreeBytes,
  };
}
export function fits(s: Sample, jobs: Array<Pick<Job, "sessions" | "backoffs">>) {
  const samples = jobs.flatMap((j) =>
    j.sessions.flatMap((v) =>
      v.model &&
      v.status === "completed" &&
      v.footprint?.peakRssBytes &&
      (v.role === "judge" || v.role === "review")
        ? [{ kind: v.role, model: v.model, f: v.footprint, server: v.serverId }]
        : [],
    ),
  );
  return [...Map.groupBy(samples, (v) => JSON.stringify([v.kind, v.model])).values()].map(
    (history) => {
      const shared = history.filter((v) => v.server);
      const rows = shared.length ? shared : history;
      const samples = shared.length ? new Set(shared.map((v) => v.server)).size : rows.length;
      const { kind, model } = rows[0],
        provider = providerOf(model);
      const max = (key: keyof Footprint) => Math.max(...rows.map((v) => v.f[key]));
      const footprint = {
        peakRssBytes: max("peakRssBytes"),
        diskBytes: max("diskBytes"),
        cpuSeconds: max("cpuSeconds"),
      };
      const limit = Math.min(
        providerLimit(provider),
        ...jobs.flatMap((j) =>
          j.backoffs.flatMap((b) => (b.provider === provider && b.limit ? [b.limit] : [])),
        ),
      );
      const parallel = Math.max(
        0,
        Math.floor(
          Math.min(
            limit,
            (s.availableMemoryBytes - s.memoryFloorBytes) / footprint.peakRssBytes,
            (Math.min(s.tempFreeBytes, s.worktreeFreeBytes) - s.diskFloorBytes) /
              Math.max(1, footprint.diskBytes),
          ),
        ),
      );
      return {
        kind,
        model,
        samples,
        confidence: samples >= 5 ? "ok" : "low",
        footprint,
        providerLimit: limit,
        parallel: s.pressure.length ? 0 : kind === "judge" ? limit : parallel,
      };
    },
  );
}
// One process census and one disk walk for all active CLI trees per tick.
const active = new Map<number, { paths: Array<string>; value: Footprint }>();
let timer: ReturnType<typeof setInterval> | undefined;
function census() {
  const rows = new Map<number, { parent: number; rss: number; ticks: number }>();
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) {
      continue;
    }
    try {
      const stat = readFileSync("/proc/" + name + "/stat", "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      rows.set(Number(name), {
        parent: Number(fields[1]),
        rss: Number(fields[21]),
        ticks: fields.slice(11, 15).reduce((n, v) => n + Number(v), 0),
      });
    } catch {
      continue;
    }
  }
  for (const [pid, { value }] of active) {
    let rss = 0,
      ticks = 0;
    const tree = [pid];
    for (const p of tree) {
      const row = rows.get(p);
      if (!row) {
        continue;
      }
      rss += row.rss;
      ticks += row.ticks;
      for (const [child, v] of rows) {
        if (v.parent === p) {
          tree.push(child);
        }
      }
    }
    value.peakRssBytes = Math.max(value.peakRssBytes, rss * page);
    value.cpuSeconds = Math.max(value.cpuSeconds, ticks / hz);
  }
  const paths = [...active.values()].flatMap((r) => r.paths);
  const du = Bun.spawnSync(["du", "-sk", "--", ...paths], { stderr: "ignore" });
  const sizes = new Map(
    du.stdout
      .toString()
      .trim()
      .split("\n")
      .map((line) => {
        const [kb, path] = line.split("\t");
        return [path, Number(kb) * 1024];
      }),
  );
  for (const { paths: dirs, value } of active.values()) {
    value.diskBytes = Math.max(
      value.diskBytes,
      dirs.reduce((n, path) => n + (sizes.get(path) ?? 0), 0),
    );
  }
}
let page: number, hz: number;
export function monitor(pid: number, paths: Array<string>, value: Footprint) {
  if (!page) {
    // Linux 64-bit auxiliary vector: AT_PAGESZ and AT_CLKTCK.
    const aux = readFileSync("/proc/self/auxv");
    for (let i = 0; i + 16 <= aux.length; i += 16) {
      const tag = aux.readBigUInt64LE(i),
        value = Number(aux.readBigUInt64LE(i + 8));
      if (tag === 6n) {
        page = value;
      }
      if (tag === 17n) {
        hz = value;
      }
    }
  }
  active.set(pid, { paths, value });
  timer ??= setInterval(census, 2000);
  return () => {
    active.delete(pid);
    if (!active.size) {
      clearInterval(timer);
      timer = undefined;
    }
  };
}
