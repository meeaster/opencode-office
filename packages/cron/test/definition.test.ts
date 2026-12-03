import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { Effect } from "effect";
import { PackageError } from "@office/sdk";
import type { Entries, Host, Run, Timer, TimerState } from "@office/sdk";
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

type Mode = "host" | "managed-host";

/** A host whose timers are a list: `set` records what it was given, `status` returns `installed`. */
function fakeHost(installed: Array<TimerState> = []) {
  const calls: Array<ReadonlyArray<Timer> | "clear"> = [];

  const host: Host = { timers: {
    set: timers => Effect.sync(() => {
      calls.push(timers);

      return ["set"];
    }),
    clear: () => Effect.sync(() => {
      calls.push("clear");

      return ["cleared"];
    }),
    status: () => Effect.succeed(installed),
  } };

  return { host, calls };
}

/** The inputs of package demo's jobs in an office of `mode`, with `settings` for the cron package. */
function inputs(mode: Mode, list: Array<Job>, settings: Settings = {}, args: Array<string> = []) {
  const rows = list.map(value => ({ id: cron.jobs.id, value, owner: "demo", namespace: "demo", settings: {}, folder: join(root, "packages/demo"), root: join(root, "packages/demo") }));
  const entries: Entries = registry => readEntries(rows, registry);
  const refuse = () => Effect.die("not in these tests");

  return { office: { dir: root, name: "test", mode, launcher: "/bin/false" }, machineData: join(root, "state/data/cron"), entries, settings, args, replaceSetting: refuse, exclude: refuse, updateExcluded: refuse, ...fakeHost() };
}

const digest: Job = { name: "digest", schedule: "15 6 * * *", script: "digest.sh" };

const managedOnly: Job = { name: "box", schedule: "@hourly", script: "digest.sh", when: "managed-host" };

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

test("up sets one timer per job that applies, running cron run <id>; down clears", async () => {
  write("packages/demo/digest.sh", "true");
  const host = inputs("host", [digest, managedOnly]);

  expect(await run(definition.up!(host))).toEqual(["set"]);
  expect(host.calls).toEqual([[{ id: "package.demo.digest", calendar: "*-*-* 06:15:00 UTC", run: ["cron", "run", "package.demo.digest"] }]]);
  expect(await run(definition.down!(host))).toEqual(["cleared"]);
  expect(host.calls.at(-1)).toEqual("clear");
});

test("sync checks every job and returns nothing; a missing script fails naming the job", async () => {
  write("packages/demo/digest.sh", "true");
  expect(await run(definition.sync!(inputs("host", [digest])))).toBeUndefined();
  expect(await failure(definition.sync!(inputs("host", [{ ...digest, script: "absent.sh" }])))).toContain("cron package.demo.digest: absent.sh must be an existing regular script");
});

test("check names a timer missing, inactive, with another schedule or no longer wanted, and reports nothing when they match", async () => {
  write("packages/demo/digest.sh", "true");
  const timer = (id: string, change: Partial<TimerState> = {}): TimerState => ({ id, files: "pair", active: true, calendar: "*-*-* 06:15:00 UTC", persistent: true, ...change });
  const checked = (installed: Array<TimerState>, settings: Settings = {}) => run(definition.check!({ ...inputs("host", [digest], settings), host: fakeHost(installed).host }));

  expect(await checked([timer("package.demo.digest")])).toEqual([]);
  expect(await checked([])).toEqual([{ level: "failed", message: "office-test-cron-package.demo.digest.timer is missing (run office up)" }]);
  expect(await checked([timer("package.demo.digest", { active: false })])).toEqual([{ level: "failed", message: "office-test-cron-package.demo.digest.timer is inactive (run office up)" }]);
  expect(await checked([timer("package.demo.digest", { calendar: "*-*-* 05:00:00 UTC" })])).toEqual([{ level: "failed", message: "office-test-cron-package.demo.digest.timer: its installed schedule differs from *-*-* 06:15:00 UTC (run office up)" }]);
  expect(await checked([timer("package.demo.digest")], { overrides: { "package.demo.digest": { enabled: false } } })).toEqual([
    { level: "failed", message: "office-test-cron-package.demo.digest.timer is no longer wanted: no job package.demo.digest applies (office up removes it)" },
    { level: "failed", message: "office-test-cron-package.demo.digest.service is no longer wanted: no job package.demo.digest applies (office up removes it)" },
  ]);
  // A job whose service was left without its timer: the timer is missing, not inactive.
  const serviceOnly = { files: "service", active: false, calendar: "", persistent: false } as const;

  expect(await checked([timer("package.demo.digest", serviceOnly)])).toEqual([{ level: "failed", message: "office-test-cron-package.demo.digest.timer is missing (run office up)" }]);
  expect(await checked([timer("package.demo.digest", { files: "timer" })])).toEqual([{ level: "failed", message: "office-test-cron-package.demo.digest.service is missing (run office up)" }]);
  // A lone timer or service no job wants is named as the file that is there.
  expect(await checked([timer("package.demo.digest"), timer("package.demo.gone", serviceOnly), timer("package.demo.left", { files: "timer" })])).toEqual([
    { level: "failed", message: "office-test-cron-package.demo.gone.service is no longer wanted: no job package.demo.gone applies (office up removes it)" },
    { level: "failed", message: "office-test-cron-package.demo.left.timer is no longer wanted: no job package.demo.left applies (office up removes it)" },
  ]);
});

test("list returns the ids of the jobs that apply, nothing with no job, and refuses extra words", async () => {
  write("packages/demo/digest.sh", "true");
  expect(await text("cron list", inputs("host", [digest, managedOnly]))).toBe("package.demo.digest");
  expect(await text("cron list", inputs("managed-host", [digest, managedOnly]))).toBe("package.demo.digest\npackage.demo.box");
  expect(await text("cron list", inputs("host", []))).toBe("");
  expect(await failure(definition.commands?.["cron list"]?.result?.(inputs("host", [digest], {}, ["extra"])))).toBe("usage: office cron list");
});

test("run exits with the script's status, and refuses an id not declared, disabled or for another mode, running nothing", async () => {
  write("packages/demo/digest.sh", "echo ran >> runs; exit 23");
  expect(await command("cron run", inputs("host", [digest], {}, ["package.demo.digest"]))).toEqual(["office cron: package.demo.digest exited 23"]);
  expect(process.exitCode).toBe(23);

  const runCommand = definition.commands?.["cron run"]?.run;

  for (const [settings, id] of [
    [{}, "package.demo.nope"],
    [{ overrides: { "package.demo.digest": { enabled: false } } }, "package.demo.digest"],
    [{}, "package.demo.box"],
  ] as const) {
    expect(await failure(runCommand?.(inputs("host", [digest, managedOnly], settings, [id])))).toBe(`cron ${id}: not enabled for this office; see office cron list`);
  }

  expect(await failure(runCommand?.(inputs("host", [digest], {}, [])))).toBe("usage: office cron run <job-id>");
});
