// The package's up and down as office calls them: a unit that fails stops up before any timer, and
// down cleans units and timers independently.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import type { Entries } from "@office/core/sdk";

import { readEntries } from "../../../src/gather.ts";
import { failureOf as cliFailureOf, run as cliRun } from "../../../test/support/effect.ts";
import { fakeMachine } from "../../../test/support/host-machine.ts";
import { workspaceSource } from "../../../test/support/package-source.ts";
import definition from "../office.ts";
import { systemd } from "../handles.ts";
import { unitDirVariable } from "../unit-files.ts";
import { fakeUserSystemd } from "./user-systemd.fixture.ts";

let root: string;
let saved: string | undefined;
let fake: ReturnType<typeof fakeUserSystemd>;

const run = <A, E>(effect: Parameters<typeof cliRun<A, E>>[0]) => cliRun(fake.provide(effect));
const failureOf = <A, E>(effect: Parameters<typeof cliFailureOf<A, E>>[0]) => cliFailureOf(fake.provide(effect));

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "office-systemd-hooks-"));
  saved = process.env[unitDirVariable];
  process.env[unitDirVariable] = join(root, "units");
  fake = fakeUserSystemd();
});

afterEach(() => {
  if (saved === undefined) {
    delete process.env[unitDirVariable];
  } else {
    process.env[unitDirVariable] = saved;
  }
  rmSync(root, { recursive: true, force: true });
});

const worker = "office-o-pkg-demo.worker.service";
const timer = "office-o-notes-one.timer";
const shipped = "[Unit]\nDescription=Worker\n\n[Service]\nExecStart=/bin/true\n\n[Install]\nWantedBy=default.target\n";

/** The registries: package demo's one unit and package notes' one timer. */
function entries(): Entries {
  const row = (id: string, owner: string, value: object) => ({ id, value, owner, namespace: owner, settings: {}, source: workspaceSource(join(root, "packages", owner)), folder: join(root, "packages", owner), root: join(root, "packages", owner) });
  const rows = [
    row(systemd.userUnits.id, "demo", { id: "worker", render: () => shipped, files: [], tools: [] }),
    row(systemd.timers.id, "notes", { resolve: () => [{ id: "one", calendar: "daily", run: ["notes"] }] }),
  ];

  return registry => readEntries(rows, registry);
}

const office = () => ({ dir: join(root, "office"), name: "o", launcher: "/opt/office" });
const machineData = () => join(root, "data");
const machine = fakeMachine({ consented: true, unattended: () => Effect.succeed({ path: ["/usr/bin"], environment: [] }) });
const up = () => definition.up!({ office: office(), entries: entries(), settings: {}, machineData: machineData(), machine, updateExcluded: () => Effect.succeed([]) });
const down = () => definition.down!({ office: office(), settings: {}, machineData: machineData() });
const units = () => existsSync(join(root, "units")) ? readdirSync(join(root, "units")).filter(file => file.startsWith("office-")).sort() : [];

test("a unit that fails to start stops up before any timer is written or enabled", async () => {
  fake.breaks.add(worker);
  expect((await failureOf(up())).message).toContain(`user units: ${worker} is failed but not ready`);
  expect(units()).toEqual([worker]);
  expect(fake.calls.some(call => call.includes(timer))).toBe(false);

  fake.breaks.clear();
  await run(up());
  expect(units()).toEqual([timer.replace(".timer", ".service"), timer, worker]);
});

test("down cleans units and timers independently: either's unreadable record leaves the other's cleanup done", async () => {
  await run(up());
  const receipts = join(machineData(), "units");

  rmSync(receipts, { recursive: true });
  writeFileSync(receipts, "not a folder");
  expect((await failureOf(down())).message).toContain(`${receipts} is a link or not a folder`);
  expect(units()).toEqual([worker]);

  // Repaired: the receipts folder back, and the unit it no longer vouched for moved aside.
  rmSync(receipts);
  mkdirSync(receipts);
  rmSync(join(root, "units", worker));
  await run(up());
  writeFileSync(join(machineData(), "timers.json"), "{}");
  expect((await failureOf(down())).message).toContain("isn't a timer record office can read");
  expect(units()).toEqual([timer.replace(".timer", ".service"), timer]);
});
