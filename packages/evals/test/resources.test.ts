import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tryClaimCapacity } from "../src/adapters/approval.ts";
import { dispatcher } from "../src/adapters/dispatch.ts";
import {
  experiment,
  guidance,
  reservations,
  resourcePreview,
  withResources,
} from "../src/adapters/resources.ts";
import { spendingLimit } from "../src/core/budget.ts";
import { caseRevision } from "../src/core/identity.ts";
import { parseCase } from "../src/core/parse.ts";

const MiB = 1_048_576;
const machine = {
  cores: 8,
  totalMemoryBytes: 16_384 * MiB,
  availableMemoryBytes: 9728 * MiB,
  memoryFloorBytes: 1536 * MiB,
  pressure: [],
};
const resources = { memoryMiB: 4096, cpus: 2 };
const limits = { byKind: { review: 4, judge: ["p"] }, byProvider: { p: 8 } };
const options = { limits, stopped: () => false, pressure: () => [], event: () => {} };
const task = { model: "p/test", resources, reservedUsd: 1 };

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "eval-capacity-"));
  return { dir, [Symbol.dispose]: () => rmSync(dir, { recursive: true, force: true }) };
}

test("experiment settings override individual fields without rewriting saved cases", () => {
  using f = scratch();
  const c = parseCase({
    id: "toy",
    prompt: "Write a greeting",
    workspace: [{ repo: "example", ref: "main" }],
    build: {
      image: "sha256:" + "a".repeat(64),
      limits: { timeoutSeconds: 90, cpus: 3 },
      checks: [
        { id: "hello", behavior: "prints hello", essential: true, tests: 1, command: "test" },
      ],
    },
  });
  if (!c.build) {
    throw Error("Expected build");
  }
  const original = caseRevision(c);
  const defaults = experiment(f.dir);
  expect(defaults.resources("review")).toEqual({ cpus: 1, memoryMiB: 1024 });
  expect(defaults.resources("judge", c)).toEqual({ cpus: 3, memoryMiB: 6144 });
  const file = join(f.dir, "eval.yaml");
  writeFileSync(file, "resources: {build: {memoryMiB: 4096}, judge: {memoryMiB: 8192, cpus: 4}}");
  const settings = experiment(f.dir);
  const build = withResources({ ...c, build: c.build }, settings.resources("review", c));
  expect(guidance(build.build.limits)).toContain("3 CPU(s), 4096 MiB RAM, 90 seconds");
  expect(settings.resources("judge", c)).toEqual({ cpus: 4, memoryMiB: 8192 });
  expect(caseRevision(c)).toBe(original);
  for (const invalid of ["cpus: 0", "memoryMiB: 0.5", "cpu: 2"]) {
    writeFileSync(file, `resources: {judge: {${invalid}}}`);
    expect(() => experiment(f.dir)).toThrow();
  }
});

test("both providers have a slot but share the same machine reservation", () => {
  using f = scratch();
  const reserve = reservations(f.dir, () => machine);
  const release = reserve(resources, "openai", 2, { provider: "claude-agent", limit: 1 });
  if (typeof release === "string") {
    throw Error(release);
  }
  expect(reserve(resources, "claude-agent", 1)).toContain("provider");
  const other = reserve(resources, "openai", 2);
  if (typeof other === "string") {
    throw Error(other);
  }
  other();
  release();
});

test("preview and dispatch combine memory, CPU, lane and provider ceilings", async () => {
  using f = scratch();
  for (const [cores, review, p, expected, reason] of [
    [8, 4, 8, 2, "memory"],
    [3, 4, 8, 1, "CPU"],
    [8, 1, 8, 1, "concurrency"],
    [8, 4, 1, 1, "provider"],
  ] as const) {
    const sample = () => ({ ...machine, cores });
    const config = { byKind: { review, judge: ["p"] }, byProvider: { p } };
    const { lines } = resourcePreview(sample(), [{ ...task, role: "review" }], config, f.dir);
    expect([...lines][0]).toContain(`up to ${expected} concurrent (${reason})`);
    const pool = dispatcher(spendingLimit(10), {
      ...options,
      limits: config,
      reserve: reservations(f.dir, sample),
    });
    let peak = 0,
      active = 0;
    await pool.run(
      Array.from({ length: 4 }, () => ({
        ...task,
        start: async () => {
          peak = Math.max(peak, ++active);
          await Promise.resolve();
          active--;
        },
      })),
      "review",
    );
    expect(peak).toBe(expected);
  }
});

test("approval binds requirements and guidance, independent of live pressure", () => {
  using f = scratch();
  const preview = (memoryMiB: number, instructions: string, free: number) =>
    resourcePreview(
      { ...machine, availableMemoryBytes: free * MiB },
      [{ role: "judge", model: task.model, resources: { ...resources, memoryMiB }, instructions }],
      limits,
      f.dir,
    ).approval;
  const plan = preview(4096, "90 seconds", 9000);
  expect(preview(4096, "90 seconds", 4000)).toEqual(plan);
  expect(preview(4096, "60 seconds", 9000)).not.toEqual(plan);
  expect(preview(2048, "90 seconds", 9000)).not.toEqual(plan);
});

test("pending work and provider slots are shared across dispatchers", () => {
  using f = scratch();
  const a = reservations(f.dir, () => machine),
    b = reservations(f.dir, () => machine);
  const unlock = tryClaimCapacity(f.dir);
  if (!unlock) {
    throw Error("Expected exclusive admission");
  }
  expect(b(resources, "p", 1)).toBe("capacity lock");
  unlock();
  const release = a(resources, "p", 1);
  if (typeof release === "string") {
    throw Error(release);
  }
  expect(b(resources, "p", 1)).toContain("provider");
  const next = b(resources, "q", 4);
  if (typeof next === "string") {
    throw Error(next);
  }
  expect(a(resources, "q", 4)).toContain("memory");
  release();
  next();
  expect(() => b({ ...resources, cpus: 9 }, "p", 1)).toThrow("eval.yaml");
  expect(() => b({ ...resources, memoryMiB: 15_000 }, "p", 1)).toThrow("1536 MiB reserved");
});

function memoryScenario(dir: string) {
  let available = 0;
  const sample = () => ({ ...machine, availableMemoryBytes: available * MiB });
  const need = { memoryMiB: 1024, cpus: 1 };
  const items = [{ ...task, role: "review" as const, resources: need }];
  const reserve = reservations(dir, sample);
  function check(free: number, slots: number) {
    available = free;
    const { lines } = resourcePreview(sample(), items, limits, dir);
    expect([...lines][0]).toContain(`up to ${slots} concurrent (memory)`);
    return reserve(need, "p", 8);
  }
  function admit(free: number, slots = 1) {
    const release = check(free, slots);
    if (typeof release === "string") {
      throw Error(release);
    }
    return release;
  }
  return { admit, blocked: (free: number) => expect(check(free, 0)).toContain("memory") };
}

test("unrelated memory pressure cannot turn a pending reservation into free capacity", () => {
  using f = scratch();
  const pool = memoryScenario(f.dir);
  const release = pool.admit(3584, 2);
  pool.blocked(2560);
  pool.blocked(3583);
  const next = pool.admit(3584);
  next();
  release();
});

test("returned RAM with unknown resident usage becomes usable when the reservation ends", () => {
  using f = scratch();
  const pool = memoryScenario(f.dir);
  const release = pool.admit(2560);
  pool.blocked(1536);
  pool.blocked(2560);
  release();
  const next = pool.admit(2560);
  next();
});

test("low memory waits, recovery starts work, failure and cancellation release it", async () => {
  using f = scratch();
  let tight = true;
  const reserve = reservations(f.dir, () =>
    tight ? { ...machine, availableMemoryBytes: 5000 * MiB } : machine,
  );
  const events: Array<string> = [];
  const stop = new AbortController();
  const pool = dispatcher(spendingLimit(10), {
    ...options,
    reserve,
    signal: stop.signal,
    wait: async () => {
      tight = false;
    },
    event: (b) => events.push(b.reason),
  });
  const failed = await pool
    .run(
      [
        {
          ...task,
          start: async () => {
            throw Error("failed");
          },
        },
      ],
      "judge",
    )
    .catch((error: unknown) => error);
  expect(failed).toEqual(Error("failed"));
  expect(events[0]).toContain("memory");
  await pool.run([{ ...task, start: async () => stop.abort() }], "judge");
  const release = reserve({ ...resources, memoryMiB: 8192 }, "p", 1);
  if (typeof release === "string") {
    throw Error(release);
  }
  release();
});

test("a sibling CLI cannot take a live slot and can reclaim it after a crash", async () => {
  using f = scratch();
  const source = `
    import { reservations } from ${JSON.stringify(join(import.meta.dir, "../src/adapters/resources.ts"))};
    const reserve = reservations(${JSON.stringify(f.dir)}, () => (${JSON.stringify(machine)}));
    const result = reserve(${JSON.stringify(resources)}, "p", 1);
    console.log(typeof result);
    setInterval(() => {}, 60000);
  `;
  const child = Bun.spawn([process.execPath, "--no-env-file", "--config=/dev/null", "-e", source], {
    cwd: f.dir,
    stdout: "pipe",
    env: { HOME: f.dir, PATH: process.env.PATH },
  });
  const reserve = reservations(f.dir, () => machine);
  try {
    const line = await child.stdout.getReader().read();
    expect(new TextDecoder().decode(line.value).trim()).toBe("function");
    expect(reserve(resources, "p", 1)).toContain("provider");
  } finally {
    child.kill("SIGKILL");
    await child.exited;
  }
  const release = reserve(resources, "p", 1);
  if (typeof release === "string") {
    throw Error(release);
  }
  release();
});
