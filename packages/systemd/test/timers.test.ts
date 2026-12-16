// Who may touch which timer unit: exact office, exact package (a and a-b, whose unit names can be
// the same), the record of what was written, and a unit systemd loaded from another file.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { PackageError } from "@office/core/sdk";
import type { Entries, OfficeInfo } from "@office/core/sdk";

import { readEntries } from "../../../src/gather.ts";

import { failureOf as cliFailureOf, run as cliRun } from "../../../test/support/effect.ts";
import { fakeMachine } from "../../../test/support/host-machine.ts";
import { workspaceSource } from "../../../test/support/package-source.ts";
import { systemd } from "../handles.ts";
import type { Timer, TimerResolver } from "../handles.ts";
import { reconcileTimers, removeTimers, timerStatus } from "../timers.ts";
import { unitDirVariable } from "../unit-files.ts";
import { fakeUserSystemd } from "./user-systemd.fixture.ts";

let root: string;
let savedUnits: string | undefined;
let fake: ReturnType<typeof fakeUserSystemd>;

const run = <A, E>(effect: Parameters<typeof cliRun<A, E>>[0]) => cliRun(fake.provide(effect));
const failureOf = <A, E>(effect: Parameters<typeof cliFailureOf<A, E>>[0]) => cliFailureOf(fake.provide(effect));

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "office-timers-"));
  savedUnits = process.env[unitDirVariable];
  process.env[unitDirVariable] = join(root, "units");
  fake = fakeUserSystemd();
});

afterEach(() => {
  if (savedUnits === undefined) {
    delete process.env[unitDirVariable];
  } else {
    process.env[unitDirVariable] = savedUnits;
  }
  rmSync(root, { recursive: true, force: true });
});

/** An office, as the package sees it, with its own folder and machine folder. */
function office(name: string) {
  const dir = join(root, name);

  mkdirSync(dir, { recursive: true });

  return { info: { dir, name, launcher: "/opt/office" } satisfies OfficeInfo, machineData: join(root, `${name}-state/data/systemd`) };
}

type Office = ReturnType<typeof office>;

/** The registries with one timer resolver per package of `wanted`, each returning its list. */
function timersOf(wanted: Record<string, ReadonlyArray<Timer> | TimerResolver>): Entries {
  const rows = Object.entries(wanted).map(([owner, list]) => ({
    id: systemd.timers.id, value: { resolve: typeof list === "function" ? list : () => list }, owner, namespace: owner, settings: {}, source: workspaceSource(""), folder: "", root: "",
  }));

  return registry => readEntries(rows, registry);
}

const machine = fakeMachine({ unattended: () => Effect.succeed({ path: ["/opt/bin", "/usr/bin"], environment: ["HOME=/home/u"] }) });

const inputs = (o: Office, wanted: Record<string, ReadonlyArray<Timer> | TimerResolver>) => ({ office: o.info, entries: timersOf(wanted), machineData: o.machineData, machine });

/** Reconciles, failing with every failure. */
const set = (o: Office, wanted: Record<string, ReadonlyArray<Timer> | TimerResolver>) => Effect.flatMap(reconcileTimers(inputs(o, wanted)), ({ lines, failed }) => failed.length ? Effect.fail(new PackageError({ message: failed.join("; ") })) : Effect.succeed(lines));

const clear = (o: Office) => Effect.flatMap(removeTimers(o.info, o.machineData), ({ lines, failed }) => failed.length ? Effect.fail(new PackageError({ message: failed.join("; ") })) : Effect.succeed(lines));

const units = () => existsSync(join(root, "units")) ? readdirSync(join(root, "units")).sort() : [];
const unit = (file: string) => readFileSync(join(root, "units", file), "utf8");
const stopped = (name: string) => fake.units.set(name, { active: "inactive", enabled: "enabled", pid: 0, invocation: "" });

/** The files the "removed …" lines name, sorted. */
const removed = (lines: ReadonlyArray<string>) => lines.flatMap(line => line.startsWith("removed ") ? line.slice("removed ".length).split(", ") : []).sort();
const daily = (id: string, words = ["notes", "digest"]) => ({ id, calendar: "*-*-* 06:00:00 UTC", run: words });

test("set, change and remove one package's timers, with words that need escaping, leaving another package's alone", async () => {
  const o = office("o");

  expect(await run(set(o, { notes: [daily("one", ["say", "100%", "$HOME"]), daily("two")], other: [daily("keep")] }))).toEqual([
    "timer office-o-notes-one: *-*-* 06:00:00 UTC, one", "timer office-o-notes-two: *-*-* 06:00:00 UTC, two", "timer office-o-other-keep: *-*-* 06:00:00 UTC, keep",
  ]);
  expect(unit("office-o-notes-one.service")).toContain(`\nEnvironment="PATH=/opt/bin:/usr/bin"\nEnvironment="HOME=/home/u"\nEnvironment="${unitDirVariable}=${join(root, "units")}"\nExecStart="/opt/office" "--office" "${o.info.dir}" "applied" "say" "100%%" "$$HOME"\n`);
  expect(unit("office-o-notes-one.timer")).toStartWith("# Generated by `office up` for the o office. Don't edit: `office up` rewrites it and `office down` removes it.\n# Owner: package notes\n[Unit]\nDescription=office o: one\n");

  const changed = await run(set(o, { notes: [{ id: "one", calendar: "Mon *-*-* 07:00:00 UTC", run: ["x"] }], other: [daily("keep")] }));
  expect(removed(changed)).toEqual(["office-o-notes-two.service", "office-o-notes-two.timer"]);
  expect(units()).toEqual(["office-o-notes-one.service", "office-o-notes-one.timer", "office-o-other-keep.service", "office-o-other-keep.timer"]);
  expect(unit("office-o-notes-one.timer")).toContain("\nOnCalendar=Mon *-*-* 07:00:00 UTC\nPersistent=true\n");

  // A package that adds no resolver any more loses its timers.
  expect(removed(await run(set(o, { other: [daily("keep")] })))).toEqual(["office-o-notes-one.service", "office-o-notes-one.timer"]);
  expect(units()).toEqual(["office-o-other-keep.service", "office-o-other-keep.timer"]);
  expect(removed(await run(clear(o)))).toEqual(["office-o-other-keep.service", "office-o-other-keep.timer"]);
  expect(units()).toEqual([]);
  expect(await run(clear(o))).toEqual([]);
});

test("a and a-b, whose units can share a name, never take each other's; one package's refusal leaves the other's timers made", async () => {
  const o = office("o");

  // office-o-a-b-x: package a's timer b-x, or package a-b's timer x.
  const both = await run(reconcileTimers(inputs(o, { a: [daily("b-x")], "a-b": [daily("x"), daily("y")] })));
  expect(both.failed.join("; ")).toContain("office-o-a-b-x.timer belongs to package a's timers, not a-b's");
  expect(units()).toEqual(["office-o-a-b-x.service", "office-o-a-b-x.timer"]);
  expect(unit("office-o-a-b-x.service")).toContain("# Owner: package a\n");

  await run(set(o, { "a-b": [daily("x")] }));
  expect(unit("office-o-a-b-x.service").split("\n").slice(0, 3)).toEqual([
    "# Generated by `office up` for the o office. Don't edit: `office up` rewrites it and `office down` removes it.", "# Owner: package a-b", "[Unit]",
  ]);
  await run(clear(o));
  expect(units()).toEqual([]);
});

test("a file office didn't record at a wanted name, and offices whose names share a prefix, are left alone", async () => {
  const o = office("o");
  const ox = office("o-x");

  // office-o-x-y-t: office o's package x-y, or office o-x's package y.
  await run(set(ox, { y: [daily("t")] }));
  expect((await failureOf(set(o, { "x-y": [daily("t")] }))).message).toContain(`${join(root, "units/office-o-x-y-t.timer")} is not an office-generated x-y unit`);
  expect(await run(clear(o))).toEqual([]);
  expect(units()).toEqual(["office-o-x-y-t.service", "office-o-x-y-t.timer"]);

  writeFileSync(join(root, "units/office-o-notes-one.timer"), "operator's file\n");
  expect((await failureOf(set(o, { notes: [daily("one")] }))).message).toContain("is not an office-generated notes unit");
  expect(unit("office-o-notes-one.timer")).toBe("operator's file\n");
});

test("a changed service blocks its replacement and its removal until repaired; down still removes the rest", async () => {
  const o = office("edited");
  const service = "office-edited-cron-task.service";

  await run(set(o, { cron: [daily("task")], notes: [daily("other")] }));
  const original = unit(service);
  writeFileSync(join(root, "units", service), original + "# local edit\n");
  fake.reset();
  expect((await failureOf(set(o, { cron: [daily("replacement")], notes: [daily("other")] }))).message).toContain("changed");
  expect(fake.calls.filter(call => call.includes("-cron-"))).toEqual([]);
  expect((await failureOf(clear(o))).message).toContain("changed");
  // The timer keeps its edited service: one logical timer goes as a whole or not at all.
  expect(units()).toEqual([service, "office-edited-cron-task.timer"]);
  writeFileSync(join(root, "units", service), original);
  await run(clear(o));
  expect(units()).toEqual([]);
});

test("a unit systemd loaded from another file is refused, wanted or retired, and nothing is written or enabled", async () => {
  const o = office("o");

  fake.overrides.set("office-o-notes-one.timer", { fragment: "/etc/systemd/user/office-o-notes-one.timer" });
  expect((await failureOf(set(o, { notes: [daily("one")] }))).message).toContain("office-o-notes-one.timer is loaded from /etc/systemd/user/office-o-notes-one.timer; office leaves it alone");
  expect(units()).toEqual([]);
  expect(fake.calls).toEqual([]);

  fake.overrides.delete("office-o-notes-one.timer");
  await run(set(o, { notes: [daily("one")] }));
  fake.overrides.set("office-o-notes-one.service", { fragment: "/run/systemd/user/office-o-notes-one.service" });
  expect((await failureOf(set(o, { notes: [daily("two")] }))).message).toContain("office-o-notes-one.service is loaded from /run/systemd/user/office-o-notes-one.service");
  expect(units()).toEqual(["office-o-notes-one.service", "office-o-notes-one.timer"]);
});

test("check names a timer missing, inactive or on another schedule, and one no longer wanted; it changes nothing", async () => {
  const o = office("o");
  const wanted = { notes: [daily("one"), daily("two"), daily("three"), daily("four")] };

  await run(set(o, wanted));
  rmSync(join(root, "units/office-o-notes-one.timer"));
  rmSync(join(root, "units/office-o-notes-two.service"));
  stopped("office-o-notes-three.timer");
  fake.reset();

  const problems = await run(timerStatus(inputs(o, { notes: [...wanted.notes.slice(0, 3), { ...daily("four"), calendar: "daily" }, daily("five")] })));
  expect(problems.map(problem => problem.message)).toEqual([
    "office-o-notes-one.timer is missing (run office up)",
    "office-o-notes-two.service is missing (run office up)",
    "office-o-notes-three.timer is inactive (run office up)",
    "office-o-notes-four.timer: its installed schedule differs from daily (run office up)",
    "office-o-notes-five.timer is missing (run office up)",
  ]);
  expect(problems.every(problem => problem.level === "failed")).toBe(true);
  expect((await run(timerStatus(inputs(o, {})))).map(problem => problem.message)).toEqual([
    "office-o-notes-four.service is no longer wanted (office up removes it)", "office-o-notes-four.timer is no longer wanted (office up removes it)",
    "office-o-notes-one.service is no longer wanted (office up removes it)", "office-o-notes-one.timer is no longer wanted (office up removes it)",
    "office-o-notes-three.service is no longer wanted (office up removes it)", "office-o-notes-three.timer is no longer wanted (office up removes it)",
    "office-o-notes-two.service is no longer wanted (office up removes it)", "office-o-notes-two.timer is no longer wanted (office up removes it)",
  ]);
  expect(fake.calls).toEqual([]);
});

test("ids and calendars must fit one safe unit name and line; a malformed list or a failing resolver is refused, leaving others' timers", async () => {
  const o = office("o");

  for (const id of ["", "-x", "a/b", "a@b", "a b", "a\nb", "x".repeat(260)]) {
    await failureOf(set(o, { notes: [daily(id)] }));
  }

  for (const calendar of ["", "daily\nOnCalendar=*", "100%", '"x"', " *-*-*", String.raw`a\b`]) {
    expect((await failureOf(set(o, { notes: [{ id: "x", calendar, run: ["x"] }] }))).message).toContain("is not a calendar a timer unit can hold");
  }
  expect(units()).toEqual([]);
  // A valid schedule can expand to a long calendar: every minute listed is still one safe line.
  const minutes = Array.from({ length: 60 }, (_, minute) => String(minute).padStart(2, "0")).join(",");
  const long = `Mon,Tue,Wed,Thu,Fri *-01,02,03,04,05,06,07,08,09,10,11,12-* 00,01,02,03,04,05,06,07,08,09,10,11,12,13,14,15,16,17,18,19,20,21,22,23:${minutes}:00 UTC`;

  expect(long.length).toBeGreaterThan(200);
  expect(await run(set(o, { notes: [{ id: "long", calendar: long, run: ["x"] }] }))).toContain(`timer office-o-notes-long: ${long}, long`);
  expect(unit("office-o-notes-long.timer")).toContain(`\nOnCalendar=${long}\nPersistent=true\n`);
  await run(clear(o));
  fake.reset();
  expect((await failureOf(set(o, { notes: [daily("x"), daily("x")] }))).message).toContain("office-o-notes-x is wanted twice");
  expect((await failureOf(set(o, { notes: [{ id: "x", calendar: "daily", run: [] }] }))).message).toContain("its timers must be a list of { id, calendar, run }");
  expect([...fake.calls, ...fake.reads]).toEqual([]);

  const failing = await run(reconcileTimers(inputs(o, { notes: () => Effect.fail(new PackageError({ message: "no jobs" })), other: [daily("keep")] })));
  expect(failing.failed).toEqual(["package notes: its timers failed: no jobs"]);
  expect(units()).toEqual(["office-o-other-keep.service", "office-o-other-keep.timer"]);
});

test("the timer record belongs to one office and unit folder and names only its owners' units; anything else stops before systemd is asked", async () => {
  const o = office("o");
  await run(set(o, { notes: [daily("one")] }));
  const path = join(o.machineData, "timers.json");
  const valid = readFileSync(path, "utf8");
  const record = JSON.parse(valid);

  for (const [changed, message] of [
    [{ ...record, office: { ...record.office, dir: join(root, "elsewhere") } }, "records the timers of office o in"],
    [{ ...record, folder: join(root, "other-units") }, "not this office's"],
    [{ ...record, files: { ...record.files, "../escape.service": { owner: "notes", sha256: "0".repeat(64) } } }, "../escape.service isn't a timer unit of package notes in office o"],
    [{ ...record, files: { ...record.files, "office-o-other-x.timer": { owner: "notes", sha256: "0".repeat(64) } } }, "office-o-other-x.timer isn't a timer unit of package notes"],
    [{ files: record.files }, "isn't a timer record office can read"],
  ] as const) {
    writeFileSync(path, JSON.stringify(changed));
    fake.reset();
    expect((await failureOf(clear(o))).message).toContain(message);
    expect((await failureOf(set(o, { notes: [daily("one")] }))).message).toContain(message);
    expect([...fake.calls, ...fake.reads]).toEqual([]);
  }
  expect(units()).toEqual(["office-o-notes-one.service", "office-o-notes-one.timer"]);
  writeFileSync(path, valid);
  await run(clear(o));
  expect(units()).toEqual([]);
});

test("removing a timer needs both its files unchanged and loaded from them, and disables the timer before its service", async () => {
  const o = office("o");
  const timer = "office-o-notes-one.timer";
  const service = "office-o-notes-one.service";

  await run(set(o, { notes: [daily("one")], other: [daily("keep")] }));
  const original = unit(service);
  writeFileSync(join(root, "units", service), "owner edits");
  fake.reset();
  expect((await run(removeTimers(o.info, o.machineData))).failed.join("; ")).toContain("changed since office wrote it");
  expect(fake.calls.filter(call => call.includes("notes"))).toEqual([]);
  expect(units()).toEqual([service, timer]);

  writeFileSync(join(root, "units", service), original);
  fake.overrides.set(timer, { fragment: "/other/unit" });
  fake.reset();
  expect((await failureOf(clear(o))).message).toContain(`${timer} is loaded from /other/unit`);
  expect(fake.calls).toEqual([]);

  fake.overrides.clear();
  fake.reset();
  await run(clear(o));
  expect(units()).toEqual([]);
  expect(fake.calls.indexOf(`disable ${timer}`)).toBeLessThan(fake.calls.indexOf(`disable ${service}`));
});

test("missing files do not let an overlapping package claim a running timer, nor its owner drop it while systemd still runs it", async () => {
  const o = office("overlap");
  const name = "office-overlap-a-b-x";

  await run(set(o, { a: [daily("b-x")] }));
  for (const file of units()) {
    rmSync(join(root, "units", file));
  }
  fake.reset();
  expect((await failureOf(set(o, { "a-b": [daily("x")] }))).message).toContain("belongs to package a's timers, not a-b's");
  expect((await failureOf(set(o, { a: [daily("other")] }))).message).toContain(`${join(root, "units", `${name}.timer`)} is gone, but systemd still has ${name}.timer running`);
  expect(fake.calls.filter(call => call.includes(name))).toEqual([]);
  expect(fake.units.get(`${name}.timer`)?.active).toBe("active");

  // Once systemd no longer has it, its enablement links go and so does its record.
  stopped(`${name}.timer`);
  fake.units.delete(`${name}.timer`);
  await run(fake.service.reload);
  expect(await run(clear(o))).toEqual([`removed ${name}.timer, ${name}.service`]);
});

test("a resolver gets its own copy of the office: changing its git identity reaches neither another resolver nor the timers' git config", async () => {
  const o = office("o");
  const git = { name: "Office Bot", email: "bot@example.com" };
  const seen: Array<string | undefined> = [];
  const timers = { ...inputs(o, {
    a: ({ office: given }) => {
      Reflect.set(given.git ?? {}, "name", "Mallory");
      return [daily("one")];
    },
    b: ({ office: given }) => {
      seen.push(given.git?.name);
      return [daily("two")];
    },
  }), office: { ...o.info, git } };

  await run(Effect.flatMap(reconcileTimers(timers), ({ failed }) => failed.length ? Effect.fail(new PackageError({ message: failed.join("; ") })) : Effect.void));
  expect(seen).toEqual(["Office Bot"]);
  expect(git.name).toBe("Office Bot");
  expect(readFileSync(join(o.machineData, "gitconfig"), "utf8")).toContain("name = Office Bot");
});
