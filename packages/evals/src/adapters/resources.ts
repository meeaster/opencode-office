import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { object, positive, text, yaml } from "../core/parse.ts";
import type { BuildSpec, Case } from "../core/types.ts";
import type { Kind, Limits } from "../core/dispatch.ts";
import { tryClaimCapacity } from "./approval.ts";
import { ownerGone, ownerMarker, evalTemp } from "./lifecycle.ts";
import { providerOf } from "../core/quota.ts";
import { sampler } from "./machine.ts";
import { atomic } from "./store.ts";

export type Resources = Pick<BuildSpec["limits"], "memoryMiB" | "cpus">;
function stage(value: unknown): Partial<Resources> {
  if (value === undefined) {
    return {};
  }
  const fields = object(value, "memoryMiB cpus");
  const result: Partial<Resources> = {};
  for (const key of ["memoryMiB", "cpus"] as const) {
    if (fields[key] !== undefined) {
      result[key] = positive(fields[key], key);
    }
  }
  return result;
}

export function experiment(dir: string) {
  const path = join(dir, "eval.yaml");
  const config: ReturnType<typeof object> = existsSync(path)
    ? yaml(readFileSync(path, "utf8"), (v) =>
        object(v, "title defaultJudgePanel process resources"),
      )
    : {};
  const values = object(config.resources === undefined ? {} : config.resources, "build judge");
  const settings = { review: stage(values.build), judge: stage(values.judge) };
  function resources(kind: Kind, c?: Case): Resources {
    const { memoryMiB, cpus } = c?.build?.limits ?? { memoryMiB: 1024, cpus: 1 };
    return { memoryMiB, cpus, ...settings[kind] };
  }
  return { config, resources };
}

export function guidance({ cpus, memoryMiB, timeoutSeconds }: BuildSpec["limits"]) {
  return `Container budget: ${cpus} CPU(s), ${memoryMiB} MiB RAM, ${timeoutSeconds} seconds. Run heavy commands sequentially unless you know they fit together.`;
}

const MiB = 1_048_576;
type Sample = Pick<
  ReturnType<ReturnType<typeof sampler>>,
  "cores" | "totalMemoryBytes" | "availableMemoryBytes" | "memoryFloorBytes" | "pressure"
>;
type Lease = Resources & { owner: string; second?: string; provider: string };

function capacity(
  s: Sample,
  need: Resources,
  workers: number,
  provider: string,
  limit: number,
  live: Array<Lease>,
) {
  const floor = Math.ceil(s.memoryFloorBytes / MiB);
  const total = Math.floor(s.totalMemoryBytes / MiB);
  if (need.cpus > s.cores || need.memoryMiB + floor > total) {
    throw Error(
      `Cannot fit ${need.cpus} CPU(s), ${need.memoryMiB} MiB on ${s.cores} CPU(s), ${total} MiB with ${floor} MiB reserved. Reduce resources in eval.yaml or use a larger host.`,
    );
  }
  // MemAvailable cannot tell us which reservations have become resident.
  const reserved = live.reduce((n, v) => n + v.memoryMiB * MiB, 0);
  const memory = s.availableMemoryBytes - s.memoryFloorBytes - reserved;
  const cores = s.cores - live.reduce((n, v) => n + v.cpus, 0);
  const bounds = {
    memory: Math.max(0, Math.floor(memory / (need.memoryMiB * MiB))),
    CPU: Math.max(0, Math.floor(cores / need.cpus)),
    provider: Math.max(
      0,
      limit - live.filter((v) => v.provider === provider || v.second === provider).length,
    ),
    concurrency: workers,
  };
  const parallel = s.pressure.length ? 0 : Math.min(...Object.values(bounds));
  const reason = s.pressure.length
    ? s.pressure.join(", ")
    : Object.entries(bounds)
        .filter(([, n]) => n === parallel)
        .map(([key]) => key)
        .join(", ");
  return { parallel, reason };
}

const directory = () => join(evalTemp, `eval-resources-${process.getuid?.()}`);
function leases(dir: string, reap: boolean) {
  if (!reap) {
    checkDirectory(dir);
  }
  const live: Array<Lease> = [];
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".json")) {
      continue;
    }
    const path = join(dir, file);
    let lease: Lease;
    try {
      const data = object(JSON.parse(readFileSync(path, "utf8")));
      const owner = text(data.owner, "owner");
      if (!/^\d+:\d+$/.test(owner)) {
        throw Error(`Invalid reservation: ${path}`);
      }
      lease = {
        owner,
        provider: text(data.provider, "provider"),
        second: data.second === undefined ? undefined : text(data.second, "second"),
        memoryMiB: positive(data.memoryMiB, "memoryMiB"),
        cpus: positive(data.cpus, "cpus"),
      };
    } catch (error) {
      // The owner can release without waiting for admission.
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        continue;
      }
      throw error;
    }
    if (ownerGone(lease.owner)) {
      if (reap) {
        rmSync(path, { force: true });
      }
    } else {
      live.push(lease);
    }
  }
  return live;
}

export function resourcePreview(
  s: Sample,
  items: Array<{
    role: Kind;
    model: string;
    builder?: string;
    resources: Resources;
    instructions?: string;
  }>,
  limits: Limits,
  dir = directory(),
) {
  const live = existsSync(dir) ? leases(dir, false) : [];
  const lines = new Set<string>();
  for (const item of items) {
    for (const provider of new Set([
      providerOf(item.model),
      ...(item.builder ? [providerOf(item.builder)] : []),
    ])) {
      const ceiling = limits.byKind[item.role];
      const { parallel, reason } = capacity(
        s,
        item.resources,
        typeof ceiling === "number" ? ceiling : Infinity,
        provider,
        limits.byProvider[provider],
        live,
      );
      const { memoryMiB, cpus } = item.resources;
      lines.add(
        `${item.role} ${provider}: ${memoryMiB} MiB, ${cpus} CPU(s) each; up to ${parallel} concurrent (${reason})`,
      );
    }
  }
  const approval = [
    { memoryFloorBytes: s.memoryFloorBytes },
    ...items.map(({ resources, instructions }) => ({ resources, instructions })),
  ];
  return { lines, approval };
}

export function reservations(dir = directory(), sample: () => Sample = sampler()) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  checkDirectory(dir);
  const owner = ownerMarker();
  return (
    need: Resources,
    provider: string,
    limit: number,
    second?: { provider: string; limit: number },
  ) => {
    const unlock = tryClaimCapacity(dir);
    if (!unlock) {
      return "capacity lock";
    }
    try {
      const live = leases(dir, true);
      const fit = capacity(sample(), need, Infinity, provider, limit, live);
      if (!fit.parallel) {
        return `${fit.reason} (${need.memoryMiB} MiB, ${need.cpus} CPU(s), ${provider})`;
      }
      if (
        second &&
        !capacity(sample(), need, Infinity, second.provider, second.limit, live).parallel
      ) {
        return "builder provider capacity";
      }
      const path = join(dir, crypto.randomUUID() + ".json");
      atomic(path, JSON.stringify({ ...need, owner, provider, second: second?.provider }));
      return () => rmSync(path, { force: true });
    } finally {
      unlock();
    }
  };
}
function checkDirectory(dir: string) {
  const info = lstatSync(dir);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || info.mode & 0o077) {
    throw Error(`Expected a private reservation directory: ${dir}`);
  }
}
export function withResources(c: Case & { build: BuildSpec }, resources?: Resources) {
  return { ...c, build: { ...c.build, limits: { ...c.build.limits, ...resources } } };
}
