import { workspaceSource } from "../../../test/support/package-source.ts";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { Effect, FileSystem } from "effect";
import { PackageError } from "@office/core/sdk";
import type { AddContext, Entries, Problem } from "@office/core/sdk";
import { tools } from "@office/core/tools/handles";

import type { Office } from "../../../src/office.ts";
import { machineData } from "../../../src/office.ts";
import { parseEntries, problemLines, readEntries } from "../../../src/gather.ts";
import type { SetUp } from "../../../src/gather.ts";
import { hostMachine, officeInfo } from "../../../src/lifecycle-inputs.ts";
import { registryProblem, registryProviders } from "../../../test/support/registries.fixture.ts";
import { collectReports } from "../../../test/support/check-report.ts";
import { grantConsent, writeMachine } from "../../../src/features/machine/record.ts";
import { hostFolders, unitDir } from "../../../test/support/machine-folders.ts";
import { failureOf as cliFailureOf, run as cliRun } from "../../../test/support/effect.ts";
import { fixtureOffice } from "../../../test/support/office.ts";
import * as units from "../units.ts";
import type { UnitsRun } from "../units.ts";
import { systemd } from "../handles.ts";
import type { UnitFacts, UnitToolClaim, UserUnitOptions } from "../handles.ts";
import type { UnitState } from "../user-systemd.ts";
import { fakeUserSystemd } from "./user-systemd.fixture.ts";

/** What a test declares: the registries' entries. */
type Declared = { readonly entries: Entries };

/** The package's inputs for `office`, with the kernel's machine facts read now. */
const unitInputs = (office: Office, declared: Declared) => Effect.map(hostMachine(office), machine => ({
  office: officeInfo(office), entries: declared.entries, machineData: machineData(office, "systemd"), machine,
}));

const reconcileUnits = (office: Office, declared: Declared, options: UnitsRun & { upgrade: boolean }) => Effect.flatMap(unitInputs(office, declared), inputs => units.reconcileUnits(inputs, options));

const precheckUnits = (office: Office, declared: Declared) => Effect.flatMap(unitInputs(office, declared), units.precheckUnits);

const runningUnit = (office: Office, declared: Declared, caller: string, id: string, options?: UnitsRun) => Effect.flatMap(unitInputs(office, declared), inputs => units.runningUnit({ ...inputs, settings: {}, caller }, id, options));

const readReceipts = (office: Office) => units.readReceipts(office, units.receiptsDir(machineData(office, "systemd")));

/** `down`'s part, failing with what it couldn't remove after removing the rest. */
const removeUnits = (office: Office) => Effect.flatMap(units.removeUnits(office, machineData(office, "systemd")), ({ lines, failed }) => failed.length ? Effect.fail(new PackageError({ message: failed.join("; ") })) : Effect.succeed(lines));

/** What check reports, each result told to `report` as `office check` used to show it: by unit. */
const unitStatus = (office: Office, declared: Declared, report: (ok: boolean | "warn", name: string, detail: string) => Effect.Effect<void>) => Effect.flatMap(Effect.flatMap(unitInputs(office, declared), units.unitStatus), (results: ReadonlyArray<Problem>) => Effect.forEach(results, ({ level, message }) => {
  const at = message.indexOf(": ");

  return report(level === "passed" ? true : level === "warning" ? "warn" : false, message.slice(0, at), message.slice(at + 2));
}, { discard: true }));

const quick = { attempts: 3, interval: 1 };

/** An in-memory user manager, and `run` and `failureOf` that run against it. */
function manager() {
  const fake = fakeUserSystemd();

  return {
    fake,
    run: <A, E>(effect: Parameters<typeof cliRun<A, E>>[0]) => cliRun(fake.provide(effect)),
    failureOf: <A, E>(effect: Parameters<typeof cliFailureOf<A, E>>[0]) => cliFailureOf(fake.provide(effect)),
  };
}

function write(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** An office in a scratch folder, with its own unit folder until `done`. */
async function scratchOffice() {
  const root = mkdtempSync(join(tmpdir(), "office-user-units-"));
  const saved = { ...process.env };
  process.env.OFFICE_MACHINE_RECORD = join(root, "machine.json");
  process.env.OFFICE_MACHINE_DIR = join(root, "machine");

  process.env.OFFICE_SYSTEMD_USER_DIR = join(root, "units");

  const done = () => {
    for (const key of ["OFFICE_SYSTEMD_USER_DIR", "OFFICE_MACHINE_RECORD", "OFFICE_MACHINE_DIR"]) {
      if (saved[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = saved[key];
      }
    }
    rmSync(root, { recursive: true, force: true });
  };

  const office = await fixtureOffice(root, { name: "test", state: join(root, "state"), tools: { sfw: { enabled: false } } });
  // Where sync says the office's tools are, as the package reads it.
  write(join(root, ".office/runtime/tools.json"), `${JSON.stringify({ mode: "host", tools: join(office.state, "tools") })}\n`);
  return { root, office, done };
}

/** Gather package declarations without loading separate fixture modules; `required` are the tools each package requires. */
function inputs(root: string, declared: Record<string, Array<UserUnitOptions>>, required: Partial<Record<string, ReadonlyArray<UnitToolClaim>>> = {}): Declared {
  const setUp: Array<SetUp> = Object.entries(declared).map(([name, units]) => {
    const folder = join(root, "packages", name);
    const registered: SetUp["registered"] = { additions: [], registries: new Map() };
    const ctx: AddContext = { add: (handle, value) => Effect.sync(() => { registered.additions.push({ id: handle.id, value }); }) };

    for (const unit of units) {
      Effect.runSync(systemd.userUnits.add(ctx, unit));
    }

    for (const tool of required[name] ?? []) {
      registered.additions.push({ id: tools.requirements.id, value: { name: tool.name, minimum: tool.minimum, bin: [...tool.bin] } });
    }

    return { name, namespace: name, settings: {}, source: workspaceSource(folder), folder, root: folder, registered };
  });

  setUp.push({
    name: "systemd", namespace: "systemd", settings: {}, source: workspaceSource(root), folder: root, root,
    registered: { additions: [], registries: registryProviders(systemd.userUnits, tools.requirements, tools.providers) },
  });
  const gathered = parseEntries(setUp);

  if (gathered.problems.length) {
    throw new Error(problemLines(gathered.problems).join("; "));
  }

  return { entries: registry => readEntries(gathered.entries, registry) };
}

const greeter = { name: "npm:greeter", minimum: "1.0.0", bin: ["greeter"] } as const;

/** Activates `version` of the greeter tool in the office's tools folder, as office up records a generation. */
function activate(office: Office, version: string) {
  const folder = join(office.state, "tools");
  const generation = `g-${version}`;
  const text = `#!/bin/sh\necho greeter ${version}\n`;
  const sha256 = `sha256:${createHash("sha256").update(text).digest("hex")}`;

  write(join(folder, "generations", generation, "bin/greeter"), text);
  write(join(folder, "generations", generation, "applied.json"), JSON.stringify({ tools: { [greeter.name]: { version, identity: `greeter ${sha256}`, names: [greeter.name], bin: { greeter: { path: join(folder, "current/bin/greeter"), sha256 } } } }, highest: { [greeter.name]: version } }));
  rmSync(join(folder, "current"), { force: true });
  symlinkSync(join("generations", generation), join(folder, "current"));
}

const shipped = `[Unit]
Description=Greeter %i
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
Environment="GREETING=hello %%h"
ExecStart=/usr/bin/env sleep infinity
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
`;

test("a shipped unit is installed byte for byte, held while running, and an unchanged up neither reloads nor restarts", async () => {
  const { root, office, done } = await scratchOffice();
  const { fake, run } = manager();
  const name = "office-test-pkg-demo.greeter.service";

  try {
    write(join(root, "packages/demo/units/greeter.service"), shipped);
    const declared = inputs(root, { demo: [{ id: "greeter", file: "units/greeter.service" }] });

    expect((await run(reconcileUnits(office, declared, { upgrade: false, patience: quick }))).lines).toEqual([`${name}: started with its new definition, ready as PID 101`]);
    expect(readFileSync(join(unitDir(), name), "utf8")).toBe(shipped);
    expect(fake.calls).toEqual([`enable ${name}, without reload`, "reload", `start ${name}`]);
    expect(fake.state(name).stale).toBe(false);
    expect(fake.units.get(name)?.ran).toBe(shipped);
    expect((await run(readReceipts(office))).get(name)?.owner).toBe("demo");

    fake.reset();
    expect((await run(reconcileUnits(office, declared, { upgrade: false, patience: quick }))).lines).toEqual([`${name}: unchanged, ready as PID 101`]);
    expect(fake.calls).toEqual([]);

    // A changed definition waits for --upgrade, which installs and reloads it before the restart.
    write(join(root, "packages/demo/units/greeter.service"), shipped.replace("RestartSec=3", "RestartSec=5"));
    expect((await run(reconcileUnits(office, declared, { upgrade: false, patience: quick }))).pending).toEqual([`${name}: its definition changed while it runs as PID 101; office up --upgrade applies them`]);
    expect(fake.calls).toEqual([]);
    expect(readFileSync(join(unitDir(), name), "utf8")).toBe(shipped);

    expect((await run(reconcileUnits(office, declared, { upgrade: true, patience: quick }))).lines).toEqual([`${name}: restarted with its new definition, ready as PID 102`]);
    expect(fake.calls).toEqual(["reload", `restart ${name}`]);
    expect(fake.units.get(name)?.ran).toContain("RestartSec=5");

    fake.reset();
    await run(reconcileUnits(office, declared, { upgrade: true, patience: quick }));
    expect(fake.calls).toEqual([]);
    expect(fake.units.get(name)?.pid).toBe(102);
  } finally {
    done();
  }
});

test("an applied upgrade verifies and restarts only its running unit", async () => {
  const { root, office, done } = await scratchOffice();
  const { fake, run, failureOf } = manager();
  const name = "office-test-pkg-demo.worker.service";
  let version = 1;
  let probed = 0;
  const binary = join(root, "packages/demo/binary");
  write(binary, "one");
  const declared = inputs(root, {
    demo: [{ id: "worker", restartWhenChanged: "binary", render: () => shipped + `# release ${version}\n`, ready: ({ pid }) => { probed = pid; return true; } }],
    other: [{ id: "sibling", render: () => shipped }],
  });
  const handle = () => runningUnit(office, declared, "demo", "worker");
  try {
    expect((await failureOf(precheckUnits(office, declared))).message).toContain("machine consent");
    await run(grantConsent(office, "fixture"));
    await run(precheckUnits(office, declared));
    expect((await failureOf(runningUnit(office, declared, "demo", "sibling"))).message).toContain("no user unit sibling");
    expect(await run(handle())).toBeUndefined();
    expect(fake.calls).toEqual([]);
    await run(reconcileUnits(office, declared, { upgrade: false }));
    const unit = (await run(handle()))!;
    const receipts = await run(readReceipts(office));
    expect(unit.pid).toBe(101);
    version++;
    fake.reset();
    write(binary, "two");
    const inside = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      return yield* effect.pipe(Effect.provideService(FileSystem.FileSystem, {
        ...fs, readFileString: (path, encoding) => path === "/proc/self/cgroup" ? Effect.succeed(`0::/user.slice/${name}/child\n`) : fs.readFileString(path, encoding),
      }));
    });
    expect((await failureOf(inside(unit.applyUpgrade()))).message).toContain("outside terminal");
    expect((await run(inside(reconcileUnits(office, declared, { upgrade: true })))).failed).toEqual([`${name}: refusing to restart the caller's unit; run from an outside terminal`]);
    expect(readFileSync(join(unitDir(), name), "utf8")).toBe(shipped + "# release 1\n");
    const pending = (await run(handle()))!;
    expect(pending.pid).toBe(101);
    expect((await failureOf(pending.applyUpgrade())).message).toContain("already pending when the handle was taken");
    expect(await run(readReceipts(office))).toEqual(receipts);
    expect(fake.calls).toEqual([]);

    expect(await run(unit.applyUpgrade())).toEqual({ pid: 103 });
    expect(probed).toBe(103);
    expect(fake.calls).toEqual(["reload", `try-restart ${name}`]);
    const { report, reports } = collectReports();
    await run(unitStatus(office, declared, report));
    expect(reports).toEqual([[true, name, "active and ready as PID 103"], [true, "office-test-pkg-other.sibling.service", "active and ready as PID 102"]]);
    fake.overrides.set(name, { invocation: "after-crash", pid: 200 });
    fake.reset();
    const restarted = (await run(handle()))!;
    expect(restarted.pid).toBe(200);
    expect((await failureOf(restarted.applyUpgrade())).message).toContain("unverified running process");
    expect(fake.calls).toEqual([]);
    fake.overrides.clear();
    const current = (await run(handle()))!;
    fake.units.set(name, { active: "inactive", enabled: "enabled", pid: 0, invocation: "" });
    fake.reset();
    expect((await failureOf(current.applyUpgrade())).message).toContain("running unit changed");
    expect(fake.calls).toEqual([]);
  } finally {
    done();
  }
});

test("only the target unit's declaration can refuse its applied upgrade", async () => {
  const { root, office, done } = await scratchOffice();
  const { run, failureOf } = manager();
  const unit = { id: "worker", render: () => shipped };
  const declared = inputs(root, { demo: [unit], other: [unit] });
  const broken = inputs(root, { demo: [unit], other: [{ ...unit, restartWhenChanged: greeter }] });
  try {
    await run(grantConsent(office, "fixture"));
    await run(reconcileUnits(office, declared, { upgrade: false }));
    const other = (await run(runningUnit(office, broken, "other", "worker")))!;
    expect(other.pid).toBe(102);
    expect((await failureOf(other.applyUpgrade())).message).toContain("package other: user unit worker restarts with tool npm:greeter");
    const demo = (await run(runningUnit(office, broken, "demo", "worker")))!;
    expect(await run(demo.applyUpgrade())).toEqual({ pid: 103 });
  } finally {
    done();
  }
});

test("an upgrade that fails readiness leaves the new process unverified", async () => {
  const { root, office, done } = await scratchOffice();
  const { run, failureOf } = manager();
  const name = "office-test-pkg-demo.worker.service";
  const declared = inputs(root, { demo: [{ id: "worker", render: () => shipped, ready: ({ pid }) => pid === 101 }] });
  try {
    await run(grantConsent(office, "fixture"));
    await run(reconcileUnits(office, declared, { upgrade: false }));
    const handle = (await run(runningUnit(office, declared, "demo", "worker", { patience: quick })))!;
    expect((await failureOf(handle.applyUpgrade())).message).toContain("PID 102 but not ready");
    expect((await run(readReceipts(office))).get(name)).toEqual({ owner: "demo", sha256: createHash("sha256").update(shipped).digest("hex") });
    const { report, reports } = collectReports();
    await run(unitStatus(office, declared, report));
    expect(reports).toEqual([["warn", name, unverified(102)]]);
  } finally {
    done();
  }
});

test("a launch unit tracks the verified host environment", async () => {
  const { root, office, done } = await scratchOffice();
  const { run } = manager();
  const path = hostFolders().envFile;
  const applyEnv = async (text: string) => {
    write(path, text);
    await run(writeMachine({ office: { dir: office.dir, name: office.name }, consented: "fixture", files: [
      { path, package: null, kind: "file", sha256: createHash("sha256").update(text).digest("hex") },
    ] }));
  };
  try {
    write(join(root, "packages/bridge/start.sh"), "true");
    const declared = inputs(root, { bridge: [{ id: "bridge", render: renderBridge }, { id: "plain", render: () => shipped }] });
    await applyEnv("export VALUE=one");
    expect((await run(reconcileUnits(office, declared, { upgrade: false }))).failed).toEqual([]);
    await applyEnv("export VALUE=two");
    const result = await run(reconcileUnits(office, declared, { upgrade: false }));
    expect(result.pending).toEqual([expect.stringContaining("launch inputs changed")]);
    expect(result.lines).toEqual(["office-test-pkg-bridge.plain.service: unchanged, ready as PID 102"]);
    write(path, "unverified");
    expect((await run(reconcileUnits(office, declared, { upgrade: true }))).pending[0]).toContain("missing, changed or unrecorded");
  } finally {
    done();
  }
});

test("a tool change restarts only the dependent unit, without rewriting or reloading; an unapplied tool holds it", async () => {
  const { root, office, done } = await scratchOffice();
  const { fake, run } = manager();
  const worker = "office-test-pkg-demo.worker.service";
  const other = "office-test-pkg-demo.other.service";

  try {
    write(join(root, "packages/demo/units/other.service"), shipped);
    write(join(root, "packages/demo/start.sh"), "exec greeter\n");
    activate(office, "1.0.0");
    const render = (facts: UnitFacts) => `[Unit]\nDescription=Worker\n\n[Service]\nType=exec\nExecStart=${facts.executable(greeter)} --serve\nRestart=on-failure\n\n[Install]\nWantedBy=default.target\n`;
    const declared = inputs(root, { demo: [{ id: "worker", render, restartWhenChanged: greeter }, { id: "other", file: "units/other.service" }] }, { demo: [greeter] });

    await run(reconcileUnits(office, declared, { upgrade: false, patience: quick }));
    const bytes = readFileSync(join(unitDir(), worker), "utf8");

    expect(bytes).toContain(`ExecStart=${join(office.state, "tools/current/bin/greeter")} --serve`);
    expect(fake.units.get(other)?.pid).toBe(102);

    activate(office, "1.1.0");
    fake.reset();
    expect(await run(reconcileUnits(office, declared, { upgrade: false, patience: quick }))).toEqual({ lines: [`${other}: unchanged, ready as PID 102`], pending: [`${worker}: its launch inputs changed while it runs as PID 101; office up --upgrade applies them`], failed: [] });
    expect(fake.calls).toEqual([]);

    expect((await run(reconcileUnits(office, declared, { upgrade: true, patience: quick }))).lines).toEqual([`${worker}: restarted, ready as PID 103`, `${other}: unchanged, ready as PID 102`]);
    expect(fake.calls).toEqual([`restart ${worker}`]);
    expect(readFileSync(join(unitDir(), worker), "utf8")).toBe(bytes);
    expect(fake.units.get(other)?.pid).toBe(102);

    // A tool that isn't the verified applied release leaves the running unit alone.
    writeFileSync(join(office.state, "tools/generations/g-1.1.0/bin/greeter"), "#!/bin/sh\necho tampered\n");
    fake.reset();
    const held = await run(reconcileUnits(office, declared, { upgrade: true, patience: quick }));

    expect(held.pending[0]).toContain(`${worker}: held at its running process, as user unit worker of package demo: tool npm:greeter 1.1.0`);
    expect(fake.calls).toEqual([]);
    expect(fake.units.get(worker)?.pid).toBe(103);

    // Stopped, it can't start on a tool office didn't verify.
    fake.units.set(worker, { active: "inactive", enabled: "enabled", pid: 0, invocation: "" });
    expect((await run(reconcileUnits(office, declared, { upgrade: true, patience: quick }))).failed[0]).toContain("tool npm:greeter 1.1.0");
    expect(fake.calls).toEqual([]);
  } finally {
    done();
  }
});

function renderBridge(this: undefined, facts: UnitFacts) {
  expect(this).toBeUndefined();

  return `[Unit]\nDescription=Bridge\n\n[Service]\nType=exec\n${facts.launch("start.sh")}\nUMask=0077\nRestart=on-failure\nRestartSec=5\n\n[Install]\nWantedBy=default.target\n`;
}

const unverified = (pid: number) => `it runs as PID ${pid}, a process office didn't start and verify; office up --upgrade restarts and verifies it`;

test("launch inputs alone restart a rendered launcher unit, and a unit that doesn't serve isn't recorded as applied", async () => {
  const { root, office, done } = await scratchOffice();
  const { fake, run } = manager();
  const name = "office-test-pkg-bridge.bridge.service";
  let serving = true;

  try {
    write(join(root, "packages/bridge/start.sh"), "exec bun dist/main.js\n");
    write(join(root, "packages/bridge/dist/main.js"), "console.log(1)\n");

    function ready(this: undefined) {
      expect(this).toBeUndefined();

      return serving;
    }

    const declared = inputs(root, { bridge: [{ id: "bridge", render: renderBridge, restartWhenChanged: ["start.sh", "dist/main.js"], ready }] });

    await run(reconcileUnits(office, declared, { upgrade: false, patience: quick }));
    const bytes = readFileSync(join(unitDir(), name), "utf8");

    expect(bytes).toContain(String.raw`cd -- \"$$5\"`);
    expect(bytes).toContain(join(root, "packages/bridge"));

    write(join(root, "packages/bridge/dist/main.js"), "console.log(2)\n");
    fake.reset();
    expect((await run(reconcileUnits(office, declared, { upgrade: true, patience: quick }))).lines).toEqual([`${name}: restarted, ready as PID 102`]);
    expect(fake.calls).toEqual([`restart ${name}`]);
    expect(readFileSync(join(unitDir(), name), "utf8")).toBe(bytes);

    fake.reset();
    await run(reconcileUnits(office, declared, { upgrade: true, patience: quick }));
    expect(fake.calls).toEqual([]);

    // Systemd says active, but the probe never answers: not ready, and the receipt no longer vouches for any process.
    serving = false;
    write(join(root, "packages/bridge/dist/main.js"), "console.log(3)\n");
    const result = await run(reconcileUnits(office, declared, { upgrade: true, patience: quick }));

    expect(result).toEqual({ lines: [], pending: [], failed: [`${name} is active as PID 103 but not ready; its change stays pending; see journalctl --user -u ${name}`] });
    expect(fake.units.get(name)?.active).toBe("active");
    expect((await run(readReceipts(office))).get(name)).toEqual({ owner: "bridge", sha256: createHash("sha256").update(bytes).digest("hex") });
    const { report, reports } = collectReports();

    await run(unitStatus(office, declared, report));
    expect(reports).toEqual([["warn", name, unverified(103)]]);

    // The unverified process is pending on a plain up, and a retry with the same inputs isn't healthy either.
    fake.reset();
    expect((await run(reconcileUnits(office, declared, { upgrade: false, patience: quick }))).pending).toEqual([`${name}: ${unverified(103)}`]);
    expect(fake.calls).toEqual([]);
    expect((await run(reconcileUnits(office, declared, { upgrade: true, patience: quick }))).failed).toEqual([`${name} is active as PID 104 but not ready; its change stays pending; see journalctl --user -u ${name}`]);

    // Back to the last verified inputs, PID 104 still runs bundle 3: it is never blessed as bundle 2, even once its probe answers.
    write(join(root, "packages/bridge/dist/main.js"), "console.log(2)\n");
    serving = true;
    fake.reset();
    expect((await run(reconcileUnits(office, declared, { upgrade: false, patience: quick }))).pending).toEqual([`${name}: ${unverified(104)}`]);
    reports.splice(0);
    await run(unitStatus(office, declared, report));
    expect(reports).toEqual([["warn", name, unverified(104)]]);
    expect(fake.calls).toEqual([]);
    expect((await run(reconcileUnits(office, declared, { upgrade: true, patience: quick }))).lines).toEqual([`${name}: restarted, ready as PID 105`]);
    expect(fake.calls).toEqual([`restart ${name}`]);
    expect((await run(readReceipts(office))).get(name)?.invocation).toBe("run-105");

    // Restarted outside office (systemd's Restart=, a reboot, a manual restart): the same inputs, but not a process office verified.
    fake.units.set(name, { active: "active", enabled: "enabled", pid: 200, invocation: "run-200" });
    fake.reset();
    expect((await run(reconcileUnits(office, declared, { upgrade: false, patience: quick }))).pending).toEqual([`${name}: ${unverified(200)}`]);
    expect(fake.calls).toEqual([]);
  } finally {
    done();
  }
});

test("check takes up's look: the recorded fragment, no pending reload, and the same process before and after the probe", async () => {
  const { root, office, done } = await scratchOffice();
  const { fake, run } = manager();
  const name = "office-test-pkg-bridge.bridge.service";
  let replace = false;
  let serving = true;

  try {
    write(join(root, "packages/bridge/units/bridge.service"), shipped);

    const ready = () => {
      // systemd replaces the process while the probe asks the old one.
      if (replace) {
        fake.units.set(name, { active: "active", enabled: "enabled", pid: 300, invocation: "run-300" });
      }

      return serving;
    };

    const declared = inputs(root, { bridge: [{ id: "bridge", file: "units/bridge.service", ready }] });
    const { report, reports } = collectReports();

    const look = async () => {
      reports.splice(0);
      await run(unitStatus(office, declared, report));

      return reports;
    };

    await run(reconcileUnits(office, declared, { upgrade: false, patience: quick }));
    fake.reset();
    expect(await look()).toEqual([[true, name, "active and ready as PID 101"]]);
    // One look before the probe and one after it vouch for the process; no third read for a diagnostic.
    expect(fake.reads).toEqual([`state ${name}`, `state ${name}`, `state ${name}`]);

    serving = false;
    fake.reset();
    expect(await look()).toEqual([[false, name, `active as PID 101, but not ready; see journalctl --user -u ${name}`]]);
    expect(fake.reads).toHaveLength(3);
    serving = true;

    fake.overrides.set(name, { stale: true });
    expect(await look()).toEqual([["warn", name, "systemd needs a reload of its unchanged definition while it runs as PID 101; office up --upgrade reloads it and checks it again"]]);
    fake.overrides.clear();

    // The failure reads systemd afresh: it names the process that replaced the probed one.
    replace = true;
    fake.reset();
    expect(await look()).toEqual([[false, name, `active as PID 300, but not ready; see journalctl --user -u ${name}`]]);
    expect(fake.reads).toHaveLength(4);
  } finally {
    done();
  }
});

test("a destination office doesn't own is refused before anything changes", async () => {
  const { root, office, done } = await scratchOffice();
  const { fake, run, failureOf } = manager();
  const name = "office-test-pkg-demo.greeter.service";
  const path = join(unitDir(), name);

  try {
    write(join(root, "packages/demo/units/greeter.service"), shipped);
    const declared = inputs(root, { demo: [{ id: "greeter", file: "units/greeter.service" }] });

    const foreign = "[Service]\nExecStart=/bin/true\n";
    write(path, foreign);
    expect((await failureOf(precheckUnits(office, declared))).message).toContain(`${path} exists and office didn't write it`);
    expect(String(await run(reconcileUnits(office, declared, { upgrade: true })).catch((error: unknown) => error))).toContain("office leaves it alone");
    expect(readFileSync(path, "utf8")).toBe(foreign);

    rmSync(path);
    await run(reconcileUnits(office, declared, { upgrade: false, patience: quick }));
    fake.reset();

    // A unit loaded from a file that shadows the destination, or with a drop-in.
    fake.overrides.set(name, { fragment: join(root, "elsewhere", name) });
    expect((await failureOf(precheckUnits(office, declared))).message).toContain(`is loaded from ${join(root, "elsewhere", name)}`);
    fake.overrides.set(name, { dropIns: `${path}.d/override.conf` });
    expect((await failureOf(precheckUnits(office, declared))).message).toContain("has drop-ins");
    fake.overrides.clear();

    // An edited file stays as edited, even when no package wants it any more.
    writeFileSync(path, `${shipped}# edited\n`);
    expect((await failureOf(precheckUnits(office, declared))).message).toContain(`${path} changed since office wrote it`);
    expect((await failureOf(removeUnits(office))).message).toContain("changed since office wrote it");
    expect(fake.calls).toEqual([]);
    expect(readFileSync(path, "utf8")).toEndWith("# edited\n");
  } finally {
    done();
  }
});

test("declarations office can't use are named", async () => {
  const { root, office, done } = await scratchOffice();
  const { failureOf } = manager();

  try {
    const declared = inputs(root, { demo: [{ id: "bridge", file: "units/bridge.service", restartWhenChanged: greeter }] });

    expect((await failureOf(precheckUnits(office, declared))).message).toContain("restarts with tool npm:greeter, which the package doesn't require or provide");
    expect(() => inputs(root, { demo: [{ id: "Bad", file: "x.service" }] })).toThrow("package demo: systemd.user-units Bad: id: Expected a string matching the RegExp");
    expect(() => inputs(root, { demo: [{ id: "up", file: "../x.service" }] })).toThrow("package demo: systemd.user-units up: file: Expected a string matching the RegExp");
    // Plain JavaScript, as a package can write it: no type stops these.
    expect(registryProblem(systemd.userUnits, { id: "both", file: "x.service", render: () => "", files: [], tools: [] })).toBe("package demo: systemd.user-units both: file or render: give exactly one");
    expect(registryProblem(systemd.userUnits, { id: "text", render: "[Unit]", files: [], tools: [] })).toBe("package demo: systemd.user-units text: render: must be a function");
    expect(registryProblem(systemd.userUnits, { id: "probe", file: "x.service", ready: true, files: [], tools: [] })).toBe("package demo: systemd.user-units probe: ready: must be a function");
  } finally {
    done();
  }
});

test("add normalizes restartWhenChanged, and adds the unit when its Effect runs", async () => {
  const added: Array<unknown> = [];
  const ctx: AddContext = { add: (_handle, value) => Effect.sync(() => void added.push(value)) };
  const plain = systemd.userUnits.add(ctx, { id: "plain", file: "units/plain.service", restartWhenChanged: [greeter, "start.sh"] });
  const rendered = systemd.userUnits.add(ctx, { id: "rendered", render: () => "[Unit]\n" });

  expect(added).toEqual([]);
  await cliRun(Effect.all([plain, rendered]));
  expect(added).toEqual([
    { id: "plain", file: "units/plain.service", tools: [{ name: greeter.name, bin: ["greeter"], minimum: "1.0.0" }], files: ["start.sh"] },
    { id: "rendered", render: expect.any(Function), tools: [], files: [] },
  ]);
});

test("units go when no package wants them and on down", async () => {
  const { root, office, done } = await scratchOffice();
  const { fake, run } = manager();
  const name = "office-test-pkg-demo.greeter.service";
  const path = join(unitDir(), name);

  try {
    write(join(root, "packages/demo/units/greeter.service"), shipped);
    const declared = inputs(root, { demo: [{ id: "greeter", file: "units/greeter.service" }] });

    await run(reconcileUnits(office, declared, { upgrade: false, patience: quick }));

    fake.reset();
    expect((await run(reconcileUnits(office, inputs(root, {}), { upgrade: false }))).lines).toEqual([`${name}: removed, as no package wants it`]);
    expect(fake.calls).toEqual([`disable ${name}`, "reload"]);
    expect(existsSync(path)).toBe(false);
    expect((await run(readReceipts(office))).size).toBe(0);

    await run(reconcileUnits(office, declared, { upgrade: false, patience: quick }));
    fake.reset();
    expect(await run(removeUnits(office))).toEqual([`${name}: removed`]);
    expect(fake.calls).toEqual([`disable ${name}`, "reload"]);
    expect(existsSync(path)).toBe(false);
    expect(await run(removeUnits(office))).toEqual([]);
  } finally {
    done();
  }
});

test("a receipt outside the office's package namespace, or not a regular file, stops up before any unit is touched; down removes the rest and names it", async () => {
  const { root, office, done } = await scratchOffice();
  const { fake, run, failureOf } = manager();
  const receipts = join(office.state, "data/systemd/units");

  try {
    write(join(root, "packages/demo/units/greeter.service"), shipped);
    const declared = inputs(root, { demo: [{ id: "greeter", file: "units/greeter.service" }] });

    await run(reconcileUnits(office, declared, { upgrade: false, patience: quick }));
    const valid = readFileSync(join(receipts, "office-test-pkg-demo.greeter.service.json"), "utf8");

    for (const [file, make] of [
      ["office-test-opencode.service.json", () => write(join(receipts, "office-test-opencode.service.json"), valid)],
      ["office-other-pkg-demo.greeter.service.json", () => write(join(receipts, "office-other-pkg-demo.greeter.service.json"), valid)],
      ["office-test-pkg-else.greeter.service.json", () => write(join(receipts, "office-test-pkg-else.greeter.service.json"), valid)],
      ["office-test-pkg-demo.linked.service.json", () => symlinkSync(join(receipts, "office-test-pkg-demo.greeter.service.json"), join(receipts, "office-test-pkg-demo.linked.service.json"))],
    ] as const) {
      make();
      fake.reset();
      expect((await failureOf(precheckUnits(office, declared))).message).toContain(join(receipts, file));
      expect((await failureOf(reconcileUnits(office, declared, { upgrade: true }))).message).toContain(join(receipts, file));
      expect(fake.calls).toEqual([]);
      rmSync(join(receipts, file));
    }

    expect(fake.units.get("office-test-pkg-demo.greeter.service")?.pid).toBe(101);
    write(join(receipts, "office-test-opencode.service.json"), valid);
    expect((await failureOf(removeUnits(office))).message).toContain(join(receipts, "office-test-opencode.service.json"));
    expect(fake.units.get("office-test-pkg-demo.greeter.service")?.pid).toBe(0);
    expect(existsSync(join(receipts, "office-test-pkg-demo.greeter.service.json"))).toBe(false);
    expect(existsSync(join(receipts, "office-test-opencode.service.json"))).toBe(true);
  } finally {
    done();
  }
});

test("on down, a modified unit keeps its receipt without preventing an independent one's removal", async () => {
  const { root, office, done } = await scratchOffice();
  const { fake, run, failureOf } = manager();
  const receipts = join(office.state, "data/systemd/units");

  try {
    const declared = inputs(root, { alpha: [{ id: "test", render: () => shipped }], beta: [{ id: "test", render: () => shipped }] });
    await run(reconcileUnits(office, declared, { upgrade: false, patience: quick }));
    writeFileSync(join(unitDir(), "office-test-pkg-alpha.test.service"), "changed");
    expect((await failureOf(removeUnits(office))).message).toContain("changed since office wrote it");
    expect(existsSync(join(receipts, "office-test-pkg-alpha.test.service.json"))).toBe(true);
    expect(existsSync(join(receipts, "office-test-pkg-beta.test.service.json"))).toBe(false);
    expect(existsSync(join(unitDir(), "office-test-pkg-beta.test.service"))).toBe(false);
    expect(fake.units.get("office-test-pkg-beta.test.service")?.pid).toBe(0);
  } finally {
    done();
  }
});

test("enabling is followed by one reload, so no unit is left needing one, and a write that fails afterwards stays office's", async () => {
  const { root, office, done } = await scratchOffice();
  const { fake, run } = manager();
  const name = "office-test-pkg-demo.greeter.service";

  try {
    write(join(root, "packages/demo/units/greeter.service"), shipped);
    const declared = inputs(root, { demo: [{ id: "greeter", file: "units/greeter.service" }] });
    // The enablement after a first write fails: the receipt already names the bytes, so nothing is foreign next time.
    fake.refuse.set(`enable ${name}, without reload`, `systemctl --user enable --no-reload ${name} failed`);
    expect((await run(reconcileUnits(office, declared, { upgrade: false, patience: quick }))).failed).toEqual([`systemctl --user enable --no-reload ${name} failed`]);
    expect(fake.calls).toEqual([`failed enable ${name}, without reload`]);
    expect((await run(readReceipts(office))).get(name)).toEqual({ owner: "demo", sha256: createHash("sha256").update(shipped).digest("hex") });
    fake.refuse.clear();
    fake.reset();
    expect((await run(reconcileUnits(office, declared, { upgrade: false, patience: quick }))).lines).toEqual([`${name}: started, ready as PID 101`]);
    expect(fake.calls).toEqual([`enable ${name}, without reload`, "reload", `start ${name}`]);
    expect(fake.state(name).stale).toBe(false);

    // Disabled behind office's back while running: re-enabled and reloaded once, not restarted.
    fake.units.set(name, { active: "active", enabled: "disabled", pid: 101, invocation: "run-101" });
    fake.reset();
    expect((await run(reconcileUnits(office, declared, { upgrade: true, patience: quick }))).lines).toEqual([`${name}: unchanged, ready as PID 101`]);
    expect(fake.calls).toEqual([`enable ${name}, without reload`, "reload"]);
    expect(fake.state(name).stale).toBe(false);

    // Stopped and disabled with an unchanged definition: enabled, reloaded once, started.
    fake.units.set(name, { active: "inactive", enabled: "disabled", pid: 0, invocation: "" });
    fake.reset();
    await run(reconcileUnits(office, declared, { upgrade: false, patience: quick }));
    expect(fake.calls).toEqual([`enable ${name}, without reload`, "reload", `start ${name}`]);

    // A unit still needing a reload isn't reported ready, and nothing restarts it.
    fake.overrides.set(name, { stale: true });
    fake.reset();
    expect((await run(reconcileUnits(office, declared, { upgrade: false, patience: quick }))).pending).toEqual([`${name}: systemd needs a reload of its unchanged definition while it runs as PID 102; office up --upgrade reloads it and checks it again`]);
    expect(fake.calls).toEqual([]);
    fake.overrides.clear();

    // The reload after a written definition fails: the retry, with the bytes already in place, reloads before it restarts.
    write(join(root, "packages/demo/units/greeter.service"), shipped.replace("RestartSec=3", "RestartSec=7"));
    fake.refuse.set("reload", "systemctl --user daemon-reload failed");
    expect((await run(reconcileUnits(office, declared, { upgrade: true, patience: quick }))).failed).toEqual(["systemctl --user daemon-reload failed"]);
    expect(fake.state(name).stale).toBe(true);
    fake.refuse.clear();
    fake.reset();
    expect((await run(reconcileUnits(office, declared, { upgrade: true, patience: quick }))).lines).toEqual([`${name}: restarted, ready as PID 103`]);
    expect(fake.calls).toEqual(["reload", `restart ${name}`]);
    expect(fake.units.get(name)?.ran).toContain("RestartSec=7");
  } finally {
    done();
  }
});

test("a unit whose install section reaches other units is refused, running or not, and nothing is written", async () => {
  const { root, office, done } = await scratchOffice();
  const { fake, run } = manager();
  const name = "office-test-pkg-demo.greeter.service";

  try {
    write(join(root, "packages/demo/units/greeter.service"), shipped);
    const declared = inputs(root, { demo: [{ id: "greeter", file: "units/greeter.service" }] });

    await run(reconcileUnits(office, declared, { upgrade: false, patience: quick }));

    for (const line of ["Also=unrelated.service", "  Alias = other.service"]) {
      write(join(root, "packages/demo/units/greeter.service"), `${shipped}${line}\n`);
      fake.reset();
      const result = await run(reconcileUnits(office, declared, { upgrade: true, patience: quick }));

      expect(result.failed).toEqual([expect.stringContaining(`its [Install] ${line.trim().split(/ *=/)[0]}= would enable or link units beyond its own`)]);
      expect(result.pending).toEqual([]);
      expect(fake.calls).toEqual([]);
      expect(readFileSync(join(unitDir(), name), "utf8")).toBe(shipped);
    }

    fake.units.set(name, { active: "inactive", enabled: "enabled", pid: 0, invocation: "" });
    expect((await run(reconcileUnits(office, declared, { upgrade: false, patience: quick }))).failed[0]).toContain("Alias=");
    expect(fake.calls).toEqual([]);
  } finally {
    done();
  }
});

test("a drop-in or shadowing file that only the reload brings in stops the activation after it", async () => {
  const { root, office, done } = await scratchOffice();
  const { fake, run } = manager();
  const name = "office-test-pkg-demo.greeter.service";
  let latent: Partial<UnitState> | undefined;

  fake.reloaded.push(() => {
    if (latent !== undefined) {
      fake.overrides.set(name, latent);
    }
  });

  try {
    write(join(root, "packages/demo/units/greeter.service"), shipped);
    const declared = inputs(root, { demo: [{ id: "greeter", file: "units/greeter.service" }] });

    await run(reconcileUnits(office, declared, { upgrade: false, patience: quick }));

    for (const [found, override] of [["has drop-ins", { dropIns: `${join(unitDir(), name)}.d/override.conf` }], ["is loaded from /etc/systemd/user/", { fragment: `/etc/systemd/user/${name}` }]] as const) {
      write(join(root, "packages/demo/units/greeter.service"), shipped.replace("RestartSec=3", `RestartSec=${found.length}`));
      latent = override;
      fake.reset();
      expect((await run(reconcileUnits(office, declared, { upgrade: true, patience: quick }))).failed).toEqual([expect.stringContaining(found)]);
      expect(fake.calls).toEqual(["reload"]);
      expect(fake.units.get(name)?.pid).toBe(101);
      latent = undefined;
      fake.overrides.clear();
      await run(fake.service.reload);
    }
  } finally {
    done();
  }
});

test("a unit whose file is gone while systemd still runs it keeps its receipt, on up and on down", async () => {
  const { root, office, done } = await scratchOffice();
  const { fake, run, failureOf } = manager();
  const name = "office-test-pkg-demo.greeter.service";

  try {
    write(join(root, "packages/demo/units/greeter.service"), shipped);
    await run(reconcileUnits(office, inputs(root, { demo: [{ id: "greeter", file: "units/greeter.service" }] }), { upgrade: false, patience: quick }));
    rmSync(join(unitDir(), name));
    fake.reset();

    expect((await run(reconcileUnits(office, inputs(root, {}), { upgrade: false }))).failed).toEqual([expect.stringContaining(`is gone, but systemd still has ${name} running as PID 101; office keeps its record`)]);
    expect((await failureOf(removeUnits(office))).message).toContain("office keeps its record");
    expect(fake.calls).toEqual([]);
    expect((await run(readReceipts(office))).has(name)).toBe(true);

    // Stopped and unloaded, its enablement link is all that's left: a link systemctl didn't make for it stops the removal.
    await run(fake.service.stop([name]));
    await run(fake.service.reload);
    const link = join(unitDir(), "default.target.wants", name);

    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(join(root, "elsewhere", name), link);
    fake.reset();
    expect((await failureOf(removeUnits(office))).message).toContain(`${link} isn't the link systemctl enable made for it; office keeps its record`);
    expect((await run(readReceipts(office))).has(name)).toBe(true);
    expect(fake.calls).toEqual([]);

    rmSync(link);
    symlinkSync(join(unitDir(), name), link);
    expect(await run(removeUnits(office))).toEqual([`${name}: removed`]);
    expect(fake.calls).toEqual(["reload"]);
    expect(lstatSync(link, { throwIfNoEntry: false })).toBeUndefined();
    expect((await run(readReceipts(office))).size).toBe(0);
  } finally {
    done();
  }
});

test("a verified unit whose only change is systemd's stale view is pending on plain up, and --upgrade reloads it without a restart; a live drop-in still refuses", async () => {
  const { root, office, done } = await scratchOffice();
  const { fake, run, failureOf } = manager();
  const name = "office-test-pkg-demo.greeter.service";
  const dropIn = join(unitDir(), `${name}.d/override.conf`);
  let onReload: Partial<UnitState> | undefined;

  // The view the next reload gives systemd; until then, `fake.overrides` is what it still has loaded.
  fake.reloaded.push(() => {
    fake.overrides.clear();

    if (onReload !== undefined) {
      fake.overrides.set(name, onReload);
    }
  });

  try {
    write(join(root, "packages/demo/units/greeter.service"), shipped);
    const declared = inputs(root, { demo: [{ id: "greeter", file: "units/greeter.service" }] });
    const pending = `${name}: systemd needs a reload of its unchanged definition while it runs as PID 101; office up --upgrade reloads it and checks it again`;

    await run(reconcileUnits(office, declared, { upgrade: false, patience: quick }));

    // The file touched with the same bytes, or a refused drop-in the user since removed that systemd still lists.
    for (const stale of [{ stale: true }, { stale: true, dropIns: dropIn }]) {
      fake.overrides.set(name, stale);
      fake.reset();
      expect(await run(reconcileUnits(office, declared, { upgrade: false, patience: quick }))).toEqual({ lines: [], pending: [pending], failed: [] });
      expect(fake.calls).toEqual([]);
      expect((await run(reconcileUnits(office, declared, { upgrade: true, patience: quick }))).lines).toEqual([`${name}: unchanged, ready as PID 101`]);
      expect(fake.calls).toEqual(["reload"]);
      fake.reset();
      await run(reconcileUnits(office, declared, { upgrade: true, patience: quick }));
      expect(fake.calls).toEqual([]);
    }

    // A drop-in still on disk refuses, loaded already or brought in by the reload.
    write(dropIn, "[Service]\nEnvironment=X=1\n");
    fake.overrides.set(name, { stale: true, dropIns: dropIn });
    fake.reset();
    expect((await failureOf(reconcileUnits(office, declared, { upgrade: true, patience: quick }))).message).toContain("has drop-ins");
    fake.overrides.set(name, { stale: true });
    onReload = { dropIns: dropIn };
    expect((await run(reconcileUnits(office, declared, { upgrade: true, patience: quick }))).failed).toEqual([expect.stringContaining("has drop-ins")]);
    expect(fake.calls).toEqual(["reload"]);
    expect(fake.units.get(name)?.pid).toBe(101);
  } finally {
    done();
  }
});

test("a unit that names no tools renders without reading the office's tools, even when their location can't be read", async () => {
  const { root, office, done } = await scratchOffice();
  const { run } = manager();

  try {
    write(join(root, ".office/runtime/tools.json"), "not where the tools are");
    write(join(root, "packages/demo/units/greeter.service"), shipped);
    const declared = inputs(root, { demo: [{ id: "greeter", file: "units/greeter.service" }] });

    expect((await run(reconcileUnits(office, declared, { upgrade: false, patience: quick }))).failed).toEqual([]);
  } finally {
    done();
  }
});
