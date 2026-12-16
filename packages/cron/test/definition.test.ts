import { workspaceSource } from "../../../test/support/package-source.ts";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { Effect } from "effect";
import { PackageError } from "@office/core/sdk";
import type { Entries, Run, SetupContext } from "@office/core/sdk";
import { systemd } from "@office/core/systemd/handles";
import type { TimerResolver } from "@office/core/systemd/handles";
import { readEntries } from "../../../src/gather.ts";
import { run } from "../../../test/support/effect.ts";
import definition from "../office.ts";
import { cron } from "../handles.ts";
import type { Job } from "../handles.ts";

type Settings = NonNullable<typeof definition.settings>["Type"];

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "office-cron-definition-"));
});

afterEach(() => {
  process.exitCode = 0;
  rmSync(root, { recursive: true, force: true });
});

function write(relative: string, text: string): void {
  const path = join(root, relative);

  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

const refuse = () => Effect.die("not in these tests");

/** The inputs of package demo's jobs with `settings` for the cron package. */
function inputs(list: Array<Job>, settings: Settings = {}, args: Array<string> = []) {
  const rows = list.map(value => ({ id: cron.jobs.id, value, owner: "demo", namespace: "demo", settings: {}, source: workspaceSource(join(root, "packages/demo")), folder: join(root, "packages/demo"), root: join(root, "packages/demo") }));
  const entries: Entries = registry => readEntries(rows, registry);

  return { office: { dir: root, name: "test", launcher: "/bin/false" }, machineData: join(root, "state/data/cron"), entries, settings, args, exclude: refuse, updateExcluded: refuse };
}

const digest: Job = { name: "digest", schedule: "15 6 * * *", script: "digest.sh" };

const box: Job = { name: "box", schedule: "@hourly", script: "digest.sh" };

/** The lines a run command printed. */
async function command(name: string, given: ReturnType<typeof inputs>): Promise<Array<string>> {
  const out = spyOn(console, "log").mockImplementation(() => undefined);
  const handler = definition.commands?.[name]?.run;

  try {
    if (handler === undefined) {
      throw new Error(`no command ${name}`);
    }
    await run(handler(given));

    return out.mock.calls.map(call => String(call[0]));
  } finally {
    out.mockRestore();
  }
}

/** A result command's returned text. */
async function text(name: string, given: ReturnType<typeof inputs>): Promise<string> {
  const result = definition.commands?.[name]?.result;

  if (result === undefined) {
    throw new Error(`no result command ${name}`);
  }
  const returned = await run(result(given));

  if (typeof returned !== "string") {
    throw new Error(`${name} returned exact text`);
  }

  return returned;
}

/** The message of the PackageError `effect` fails with. */
async function failure(effect: Run<unknown> | undefined): Promise<string> {
  if (effect === undefined) {
    throw new Error("no such function");
  }
  const error = await run(Effect.flip(effect));

  expect(error).toBeInstanceOf(PackageError);

  return error.message;
}

const isResolver = (value: unknown): value is TimerResolver => typeof value === "function";

test("setup adds one timer resolver: a timer per job that applies, running cron run <id>, with the settings setup got", async () => {
  write("packages/demo/digest.sh", "true");
  const resolvers: Array<TimerResolver> = [];
  const registered: Array<string> = [];
  const settings: Settings = { overrides: { "package.demo.box": { schedule: "@daily" } } };
  const ctx: SetupContext<Settings> = {
    settings, machineData: join(root, "state/data/cron"),
    registry: handle => Effect.sync(() => void registered.push(handle.id)),
    add: (handle, value) => Effect.sync(() => {
      if (handle.id === systemd.timers.id && typeof value === "object" && value !== null && "resolve" in value && isResolver(value.resolve)) {
        resolvers.push(value.resolve);
      }
    }),
    providers: { selected: () => true, require: () => Effect.void },
  };

  await run(definition.setup!(ctx));
  expect(registered).toEqual(["cron.jobs"]);
  expect(resolvers).toHaveLength(1);
  const { office, entries } = inputs([digest, box]);
  const resolved = resolvers[0]({ office, entries });

  expect(await run(Effect.isEffect(resolved) ? resolved : Effect.succeed(resolved))).toEqual([
    { id: "package.demo.digest", calendar: "*-*-* 06:15:00 UTC", run: ["cron", "run", "package.demo.digest"] },
    { id: "package.demo.box", calendar: "*-*-* 00:00:00 UTC", run: ["cron", "run", "package.demo.box"] },
  ]);
});

test("sync checks every job and returns nothing; a missing script fails naming the job", async () => {
  write("packages/demo/digest.sh", "true");
  expect(await run(definition.sync!(inputs([digest])))).toBeUndefined();
  expect(await failure(definition.sync!(inputs([{ ...digest, script: "absent.sh" }])))).toContain("cron package.demo.digest: absent.sh must be an existing regular script");
});

test("list --json includes override provenance only for effective jobs and never script paths", async () => {
  write("packages/demo/digest.sh", "not executed");
  const settings = { overrides: { "package.demo.digest": { schedule: "@daily" }, "package.demo.box": { enabled: false } } };
  const output = await text("cron list", inputs([digest, box], settings, ["--json"]));
  expect(output).toBe(JSON.stringify([{
    id: "package.demo.digest", schedule: "@daily", calendar: "*-*-* 00:00:00 UTC", declared: digest.schedule, override: true,
  }]));
});

test("list returns the ids of the jobs that apply, nothing with no job, and refuses extra words", async () => {
  write("packages/demo/digest.sh", "true");
  expect(await text("cron list", inputs([digest, box]))).toBe("package.demo.digest\npackage.demo.box");
  expect(await text("cron list", inputs([]))).toBe("");
  expect(await failure(definition.commands?.["cron list"]?.result?.(inputs([digest], {}, ["extra"])))).toBe("usage: office cron list");
});

test("run exits with the script's status, and refuses an undeclared or disabled id, running nothing", async () => {
  write("packages/demo/digest.sh", "echo ran >> runs; exit 23");
  expect(await command("cron run", inputs([digest], {}, ["package.demo.digest"]))).toEqual(["office cron: package.demo.digest exited 23"]);
  expect(process.exitCode).toBe(23);

  const runCommand = definition.commands?.["cron run"]?.run;

  for (const [settings, id] of [
    [{}, "package.demo.nope"],
    [{ overrides: { "package.demo.digest": { enabled: false } } }, "package.demo.digest"],
  ] as const) {
    expect(await failure(runCommand?.(inputs([digest, box], settings, [id])))).toBe(`cron ${id}: not enabled for this office; see office cron list`);
  }

  expect(await failure(runCommand?.(inputs([digest], {}, [])))).toBe("usage: office cron run <job-id>");
});
