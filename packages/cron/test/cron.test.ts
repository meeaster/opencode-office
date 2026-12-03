import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { Effect } from "effect";
import { run } from "../../../test/support/effect.ts";
import { registryProblem } from "../../../test/support/registries.fixture.ts";
import { effectiveJobs as effective } from "../effective.ts";
import { cron } from "../handles.ts";
import type { GivenSettings, Job } from "../handles.ts";
import { runJob } from "../runner.ts";
import { calendar, parseSchedule } from "../schedule.ts";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "office-cron-package-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function write(relative: string, text: string): void {
  const path = join(root, relative);

  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

type Mode = "host" | "managed-host";

const office = (mode: Mode = "host", dir = root) => ({ dir, name: "test", mode, launcher: join(root, "bin/office") });

/** Entries as `entries(cron.jobs)` returns them, owned by `owner` in packages/<owner>. */
function declared(owner: string, ...list: Array<Job>) {
  return list.map(value => ({ value, owner, folder: join(root, "packages", owner) }));
}

/** Packages demo and office with their scripts, and the office's own script. */
function scripts(): void {
  write("packages/demo/digest.sh", String.raw`printf '%s\n' "$PWD" >> package-runs`);
  write("packages/office/updater.sh", "true");
  write("cron/office.sh", String.raw`printf '%s\n' "$PWD" >> office-runs`);
}

const demo = () => declared("demo",
  { name: "digest", schedule: "15 6 * * *", script: "digest.sh" },
  { name: "host", schedule: "*/20 * * * MON", script: "digest.sh", when: "host" });

const updater = () => declared("office", { name: "update", schedule: "30 7 * * *", script: "updater.sh", when: "managed-host" });

const own = { jobs: { digest: { schedule: "0 6 * * *", script: "cron/office.sh" } } };

const ids = (list: Array<{ id: string }>) => list.map(job => job.id);

const effectiveJobs = (...args: Parameters<typeof effective>) => run(effective(...args));

/** Expects effectiveJobs to fail with a PackageError whose message contains `message`. */
async function refused(args: Parameters<typeof effective>, message: string): Promise<void> {
  const failure = await run(Effect.flip(effective(...args)));

  expect(failure._tag).toBe("PackageError");
  expect(failure.message).toContain(message);
}

test("the registry validates declared jobs and names the job and rejected field", () => {
  const job = { name: "digest", schedule: "@daily", script: "scripts/digest.sh" };

  expect(registryProblem(cron.jobs, job)).toBe("");
  expect(registryProblem(cron.jobs, { ...job, when: "managed-host" })).toBe("");

  const refused: Array<[object, string]> = [
    [{ ...job, schedule: "every tuesday" }, 'cron.jobs digest: schedule must be five UTC cron fields or a macro such as @daily, not "every tuesday"'],
    [{ ...job, schedule: "*/0 * * * *" }, "schedule must be"],
    [{ ...job, schedule: "0 99 * * *" }, "schedule must be"],
    [{ ...job, schedule: "@reboot" }, "schedule must be"],
    [{ ...job, schedule: "0 0 0 * * *" }, "schedule must be"],
    [{ ...job, schedule: "0 0 ? * *" }, "schedule must be"],
    [{ ...job, schedule: "*/60 * * * *" }, "schedule must be"],
    [{ ...job, schedule: "0 0 * * *\n* * * * * touch x" }, "schedule must be"],
    [{ ...job, schedule: 6 }, "cron.jobs digest: schedule: Expected string"],
    [{ ...job, script: "../outside.sh" }, "cron.jobs digest: script: Expected a string matching the RegExp"],
    [{ ...job, script: "/tmp/run.sh" }, "script: Expected a string matching the RegExp"],
    [{ ...job, script: "run.sh; id" }, "script: Expected a string matching the RegExp"],
    [{ ...job, script: "scripts/./run.sh" }, "script: Expected a string matching the RegExp"],
    [{ ...job, script: "run.txt" }, "script: Expected a string matching the RegExp"],
    [{ ...job, name: "a".repeat(49) }, "name: Expected a value with a length of at most 48"],
    [{ ...job, name: "constructor" }, "cron.jobs constructor: name: must not be constructor, prototype or __proto__"],
    [{ ...job, name: "Digest" }, "name: Expected a string matching the RegExp"],
    [{ ...job, name: 7 }, "cron.jobs: name: Expected string"],
    [{ ...job, when: "external" }, 'cron.jobs digest: when: Expected "host" | "managed-host"'],
    [{ ...job, enabled: false }, "cron.jobs digest: enabled is not declared"],
  ];

  expect(registryProblem(cron.jobs, { ...job, name: "a".repeat(48) })).toBe("");

  for (const [input, message] of refused) {
    expect(registryProblem(cron.jobs, input)).toContain(message);
  }
});

test("a schedule's OnCalendar: the built-in and office schedules as before, macros, names and 7 for Sunday, and a field every value fills as *", () => {
  const rendered = (schedule: string) => {
    const fields = parseSchedule(schedule);

    return fields === undefined ? undefined : calendar(fields);
  };

  expect(["30 7 * * *", "30 6 * * *", "0 6 * * *"].map(rendered)).toEqual(["*-*-* 07:30:00 UTC", "*-*-* 06:30:00 UTC", "*-*-* 06:00:00 UTC"]);
  expect(rendered("@weekly")).toBe("Sun *-*-* 00:00:00 UTC");
  expect(rendered("*/20 1,3 * jan-MAR 5-7")).toBe("Sun,Fri,Sat *-01,02,03-* 01,03:00,20,40:00 UTC");
  expect(rendered(" 0 6 * * * ")).toBe("*-*-* 06:00:00 UTC");
  expect(rendered("*/1 *,5 * * *")).toBe("*-*-* *:*:00 UTC");
});

test("effective jobs: the office's own first, then packages'; when decides by mode, and host covers a managed host", async () => {
  scripts();
  const entries = [...updater(), ...demo()];

  expect(ids(await effectiveJobs(office("host"), entries, own))).toEqual(["office.digest", "package.demo.digest", "package.demo.host"]);
  expect((await effectiveJobs(office("managed-host"), entries, own)).map(job => [job.id, job.owner, job.calendar])).toEqual([
    ["office.digest", "office", "*-*-* 06:00:00 UTC"],
    ["package.office.update", "office", "*-*-* 07:30:00 UTC"],
    ["package.demo.digest", "demo", "*-*-* 06:15:00 UTC"],
    ["package.demo.host", "demo", "Mon *-*-* *:00,20,40:00 UTC"],
  ]);
  expect((await effectiveJobs(office(), declared("demo", { name: "digest", schedule: "@daily", script: "digest.sh" }), {}))[0].script).toBe(join(root, "packages/demo/digest.sh"));
  // No settings at all: the packages' jobs on their own schedules.
  expect(ids(await effectiveJobs(office("host"), entries, {}))).toEqual(["package.demo.digest", "package.demo.host"]);
});

test("overrides disable or reschedule a package's job; one for a job of another mode is accepted, and enabled: true doesn't force it", async () => {
  scripts();
  const entries = [...updater(), ...demo()];

  const settings = { ...own, overrides: {
    "package.demo.digest": { enabled: false },
    "package.demo.host": { schedule: "0 5 * * *" },
    "package.office.update": { enabled: true, schedule: "15 9 * * *" },
  } };

  expect((await effectiveJobs(office("host"), entries, settings)).map(job => [job.id, job.schedule, job.calendar])).toEqual([
    ["office.digest", "0 6 * * *", "*-*-* 06:00:00 UTC"],
    ["package.demo.host", "0 5 * * *", "*-*-* 05:00:00 UTC"],
  ]);
  expect(ids(await effectiveJobs(office("managed-host"), entries, { overrides: { "package.office.update": { enabled: false } } }))).toEqual(["package.demo.digest", "package.demo.host"]);
});

test("an override naming no declared job is an error: an unknown id, a deselected package's, one of the office's own; and one whose schedule isn't one", async () => {
  scripts();
  const entries = [...updater(), ...demo()];
  const fails = (overrides: GivenSettings, message: string) => refused([office(), entries, { ...own, overrides }], message);

  await fails({ "package.demo.nope": { enabled: false } }, "cron override package.demo.nope: no selected package declares this job");
  await fails({ "package.tracks.digest": { schedule: "@daily" } }, "cron override package.tracks.digest: no selected package declares this job");
  await fails({ "office.digest": { enabled: false } }, "cron override office.digest: the office's own jobs have no overrides");
  await fails({ "package.demo.digest": { schedule: "every tuesday" } }, "cron override package.demo.digest: schedule must be");
  // Five fields whose hour is out of range: named by the override's id, not a bare field error.
  await fails({ "package.demo.digest": { schedule: "0 99 * * *" } }, 'cron override package.demo.digest: schedule must be five UTC cron fields or a macro such as @daily, not "0 99 * * *"');
  await fails({ "package.demo.digest": { enabled: "false" } }, "cron override package.demo.digest: enabled must be true or false");
  await fails({ "package.demo.digest": { when: "host" } }, "cron override package.demo.digest: can only set schedule and enabled");
});

test("every script is checked on disk, a disabled job's and another mode's too: a regular file in its folder, reached through no symlink", async () => {
  scripts();
  write("outside.sh", "true");
  symlinkSync(join(root, "outside.sh"), join(root, "packages/demo/linked.sh"));
  const disabled = { overrides: { "package.demo.gone": { enabled: false } } };

  await refused([office(), declared("demo", { name: "gone", schedule: "@daily", script: "absent.sh" }), disabled], "cron package.demo.gone: absent.sh must be an existing regular script inside package demo's folder, with no symlink");
  await refused([office(), declared("demo", { name: "linked", schedule: "@daily", script: "linked.sh", when: "managed-host" }), {}], "cron package.demo.linked: linked.sh must be an existing regular script");
  await refused([office(), [], { jobs: { mine: { schedule: "@daily", script: "cron/absent.sh" } } }], "cron office.mine: cron/absent.sh must be an existing regular script inside the office folder");

  // The office's own jobs are checked as declared ones are, as plain values.
  for (const [jobs, message] of [
    [{ mine: { schedule: "@daily", script: "../outside.sh" } }, "cron office.mine: script must be a relative .sh path"],
    [{ mine: { schedule: "every tuesday", script: "cron/office.sh" } }, "cron office.mine: schedule must be"],
    [{ mine: { schedule: "@daily" } }, "cron office.mine: script must be"],
    [{ mine: { schedule: "@daily", script: "cron/office.sh", when: "host" } }, "cron office.mine: must have a schedule and a script, and nothing else"],
    [{ Mine: { schedule: "@daily", script: "cron/office.sh" } }, "cron office.Mine: job name"],
    [[], "cron settings: jobs must map job names"],
  ] as const) {
    await refused([office(), [], { jobs }], message);
  }
});

test("a schedule restricting both day fields is refused for a job that runs, as is a unit name too long", async () => {
  scripts();
  const both = declared("demo", { name: "digest", schedule: "0 1 1 * MON", script: "digest.sh" });

  await refused([office("host"), both, {}], "cron package.demo.digest: \"0 1 1 * MON\" restricts both the day of the month and the weekday");
  await refused([office("managed-host"), both, {}], "restricts both");
  expect(await effectiveJobs(office("host"), both, { overrides: { "package.demo.digest": { enabled: false } } })).toEqual([]);

  const long = { ...office("host"), name: "o".repeat(230) };

  await refused([long, declared("demo", { name: "digest", schedule: "@daily", script: "digest.sh" }), {}], "cron package.demo.digest: its systemd unit name is too long");
});

test("the same name twice in one package is an error naming both; two packages may each use it", async () => {
  scripts();
  write("packages/other/digest.sh", "true");
  const job = { name: "digest", schedule: "@daily", script: "digest.sh" };

  await refused([office(), declared("demo", job, job), {}], "package demo: declares the job digest twice");
  expect(ids(await effectiveJobs(office(), [...declared("demo", job), ...declared("other", job)], {}))).toEqual(["package.demo.digest", "package.other.digest"]);
});

test("a run executes the script from the office folder with the launcher, and returns its status", async () => {
  scripts();
  write("packages/demo/fail.sh", "echo \"$OFFICE_CRON_COMMAND\" > launcher; exit 23");
  const out = spyOn(console, "log").mockImplementation(() => undefined);

  try {
    const [digest] = await effectiveJobs(office(), declared("demo", { name: "digest", schedule: "@daily", script: "digest.sh" }), {});
    const fail = { id: "package.demo.fail", script: join(root, "packages/demo/fail.sh") };

    expect(await run(runJob(office("host"), digest))).toBe(0);
    expect(readFileSync(join(root, "package-runs"), "utf8")).toBe(`${root}\n`);
    expect(await run(runJob(office("host"), fail))).toBe(23);
    expect(readFileSync(join(root, "launcher"), "utf8")).toBe(`${join(root, "bin/office")}\n`);
    expect(out.mock.calls.map(call => call[0])).toEqual(["office cron: package.demo.digest exited 0", "office cron: package.demo.fail exited 23"]);
  } finally {
    out.mockRestore();
  }
});
