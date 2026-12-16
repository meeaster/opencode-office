// Packages' native user units (`systemd.userUnits.add`). Each unit is
// `office-<office>-pkg-<package>.<id>.service`; its text is the package's own, shipped or rendered
// here from the office's and machine's facts.
//
// One receipt per destination in this package's machine folder (`<machineData>/units/<unit>.json`)
// records its owner, the SHA-256 of the bytes written (the writer's hash: unit-files.ts), and the
// revision last verified ready with the systemd invocation that served it: those bytes with the
// identities of the tools and files the unit names in `restartWhenChanged`. So:
//
// - Plain `up` installs and starts a missing or stopped unit, leaves a running current one alone
//   (no reload, no restart), and reports a running unit whose definition or launch inputs changed,
//   or whose invocation isn't the verified one (systemd or someone else restarted it), or whose
//   unchanged file systemd needs to reload; `--upgrade` reloads that one and checks it again, no restart.
// - `up --upgrade` writes a changed definition and reloads before restarting; a change to launch
//   inputs alone restarts without rewriting the unit or reloading, unless systemd still needs one.
// - The receipt drops its verified revision before a unit starts or restarts. A unit is ready once
//   systemd runs a new main process from exactly the recorded file, with no drop-in or pending
//   reload, and the package's probe, if any, answers that same process; only then does its receipt
//   take the new revision and invocation.
// - A unit whose tool isn't the verified applied release is held when running and refused otherwise.
// - A unit no package wants any more is stopped, disabled and removed on up; on `office down` every
//   unit a receipt holds is, each on its own, so one that can't go doesn't keep the others.
//
// On up, ownership is checked for every destination before anything changes; one problem stops the run.
import { join, relative } from "node:path";

import { Effect, FileSystem, Option, Result, Schedule, Schema } from "effect";
import { PackageError } from "@office/core/sdk";
import type { AppliedInputs, Entries, HostMachine, OfficeInfo, Problem } from "@office/core/sdk";
import { activeBin, readLocation, readRecord, resolveIn } from "@office/core/tools/applied";
import type { AppliedRecord, Resolved } from "@office/core/tools/applied";
import { tools } from "@office/core/tools/handles";
import { systemd } from "./handles.ts";
import type { RunningUnit, UnitFacts, UnitToolClaim, UserUnit } from "./handles.ts";
import { launchProfile, packageLaunch } from "./launch.ts";
import type { LaunchProfile } from "./launch.ts";
import { activationProblem, atomicWrite, enableUnit, fsFailure, installProblem, ownershipProblem, removeUnit, running, unitFolder, unitPresent, unitSha256, writeUnit } from "./unit-files.ts";
import { UserSystemd } from "./user-systemd.ts";
import type { UnitState } from "./user-systemd.ts";

/** A destination's receipt: who owns it, the bytes written, and the revision last verified ready, with the invocation that served it. */
export type Receipt = { owner: string; sha256: string; applied?: string; invocation?: string };

const Sha256Text = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const ReceiptFile = Schema.Struct({ owner: Schema.String, sha256: Sha256Text, applied: Schema.optionalKey(Sha256Text), invocation: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))) });

/** How long a started unit gets to serve. */
type Patience = { attempts: number; interval: number };

const patience: Patience = { attempts: 60, interval: 500 };

/** How long the lifecycle waits for a started unit; tests give short patience. */
export type UnitsRun = { patience?: Patience };

/** What the units read of a run: the office, the registries, this package's machine folder and the machine's facts. */
export type UnitInputs = { readonly office: OfficeInfo; readonly entries: Entries; readonly machineData: string; readonly machine: HostMachine };

/** A unit a selected package declares, before rendering. */
type Declared = { owner: string; name: string; dir: string; unit: UserUnit };

/** A declared unit rendered: its text, the identity of its launch inputs, and the revision both make. */
type Desired = Declared & { text: string; sha256: string; revision: string; facts: UnitFacts };

function unitName(office: Pick<OfficeInfo, "name">, owner: string, id: string): string {
  return `office-${office.name}-pkg-${owner}.${id}.service`;
}

/** Where the receipts are: `units/` in this package's machine folder. */
export function receiptsDir(machineData: string): string {
  return join(machineData, "units");
}

const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : typeof error === "object" && error !== null && "message" in error ? String(error.message) : String(error);
}

/** `effect` with a defect as its failure too, for a step whose every failure is a line. */
const anyFailure = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, unknown, R> => effect.pipe(Effect.catchDefect(defect => Effect.fail(defect)));

const receiptFolder = Effect.fnUntraced(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const info = yield* fs.lstat(dir).pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)), Effect.mapError(fsFailure));

  if (info === undefined) {
    return undefined;
  }

  if (info.type !== "Directory") {
    return yield* new PackageError({ message: `${dir} is a link or not a folder, so office doesn't read unit receipts through it; move it aside` });
  }

  return dir;
});

/** The package a receipt file names, when it is a unit receipt of this office's namespace. */
function receiptOwner(office: Pick<OfficeInfo, "name">, file: string): string | undefined {
  const prefix = `office-${office.name}-pkg-`;

  if (!file.startsWith(prefix)) {
    return undefined;
  }

  return /^([a-z0-9][a-z0-9-]*)\.[a-z0-9][a-z0-9-]{0,47}\.service\.json$/.exec(file.slice(prefix.length))?.[1];
}

/** A receipt's problem, which stops what reads it before it reaches any unit. */
type ReceiptRead = { name: string; receipt: Receipt } | { problem: string };

/** Every receipt in `dir`, each read or the problem with it: anything but a receipt of this office's package namespace, a regular file naming the owner its name does. */
const receiptFiles = Effect.fnUntraced(function* (office: Pick<OfficeInfo, "name">, dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const folder = yield* receiptFolder(dir);
  const found: Array<ReceiptRead> = [];

  if (folder === undefined) {
    return found;
  }

  for (const file of (yield* fs.readDirectory(folder).pipe(Effect.mapError(fsFailure))).sort()) {
    const path = join(folder, file);
    const owner = receiptOwner(office, file);

    if (owner === undefined) {
      found.push({ problem: `${path} isn't a receipt of a unit of office ${office.name}'s packages; move it aside` });
      continue;
    }

    if ((yield* fs.lstat(path).pipe(Effect.mapError(fsFailure))).type !== "File") {
      found.push({ problem: `${path} is a link or not a regular file; move it aside` });
      continue;
    }
    const text = yield* fs.readFile(path).pipe(Effect.map(bytes => utf8.decode(bytes)), Effect.orElseSucceed(() => undefined));
    const parsed = text === undefined ? undefined : Schema.decodeUnknownResult(Schema.fromJsonString(ReceiptFile))(text);

    if (parsed === undefined || Result.isFailure(parsed) || parsed.success.owner !== owner) {
      found.push({ problem: `${path} isn't a unit receipt office can read; restore it or move it aside` });
      continue;
    }
    found.push({ name: file.slice(0, -".json".length), receipt: parsed.success });
  }

  return found;
});

/** Every receipt, by unit name; any problem with one stops the caller before it reaches any unit. */
export const readReceipts = Effect.fn("units.readReceipts")(function* (office: Pick<OfficeInfo, "name">, dir: string) {
  const receipts = new Map<string, Receipt>();

  for (const read of yield* receiptFiles(office, dir)) {
    if ("problem" in read) {
      return yield* new PackageError({ message: read.problem });
    }
    receipts.set(read.name, read.receipt);
  }

  return receipts;
});

/** Writes a receipt whole, as `writeUnit` records through it at once. `receiptFolder` checks the folder first. */
const writeReceipt = (dir: string, name: string, receipt: Receipt) => atomicWrite(join(dir, `${name}.json`), `${JSON.stringify(receipt, null, 2)}\n`);

const saveReceipt = Effect.fnUntraced(function* (dir: string, name: string, receipt: Receipt) {
  yield* receiptFolder(dir);
  yield* writeReceipt(dir, name, receipt);
});

const dropReceipt = Effect.fnUntraced(function* (dir: string, name: string) {
  const fs = yield* FileSystem.FileSystem;

  yield* fs.remove(join(dir, `${name}.json`), { force: true }).pipe(Effect.mapError(fsFailure));
});

const packageFile = Effect.fnUntraced(function* (dir: string, file: string, what: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = join(dir, file);
  const info = yield* fs.stat(path).pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)));
  const inside = info?.type === "File" && !relative(yield* fs.realPath(dir), yield* fs.realPath(path)).startsWith("..");

  if (!inside) {
    return yield* new PackageError({ message: `${what}: ${file} must be a file inside the package` });
  }

  return path;
});

/** Whether `owner` requires or provides `tool` with the handle it names, as the tools registries say. */
function declaresTool(entries: Entries, owner: string, tool: UnitToolClaim): boolean {
  const covers = (bin: ReadonlyArray<string>) => tool.bin.every(name => bin.includes(name));

  return entries(tools.requirements).some(({ owner: by, value }) => by === owner && value.name === tool.name && value.minimum === tool.minimum && covers(value.bin))
    || entries(tools.providers).some(({ owner: by, value }) => by === owner && value.name === tool.name && tool.minimum === undefined && covers(value.bin));
}

/** The units packages declare, and a problem for each declaration office can't use. */
type Declarations = { units: Array<Declared>; problems: Array<string> };

/** The units the office's packages declare. */
function declaredUnits(office: OfficeInfo, entries: Entries, only?: { owner: string; id: string }): Declarations {
  const units: Array<Declared> = [];
  const problems: Array<string> = [];

  for (const { value, owner, folder } of entries(systemd.userUnits)) {
    if (only && (only.owner !== owner || only.id !== value.id)) {
      continue;
    }

    for (const tool of value.tools) {
      if (!declaresTool(entries, owner, tool)) {
        problems.push(`package ${owner}: user unit ${value.id} restarts with tool ${tool.name}, which the package doesn't require or provide with that handle; pass the handle its tools.require or tools.provide returned`);
      }
    }

    units.push({ owner, name: unitName(office, owner, value.id), dir: folder, unit: value });
  }

  return { units, problems };
}

function resolveTool(record: AppliedRecord, folder: string, tool: UnitToolClaim, bin: string) {
  const name = record.tools[tool.name] === undefined ? Object.keys(record.tools).find(key => record.tools[key].names.includes(tool.name)) : tool.name;
  const applied = name === undefined ? undefined : record.tools[name];

  if (applied === undefined) {
    return Effect.succeed<Resolved>({ status: "missing" });
  }

  return resolveIn(record, { name: tool.name, minimum: tool.minimum ?? applied.version, bin }, folder);
}

/**
 * What a declared unit's render and probe know. `launch` runs inside the package's synchronous
 * render, so it records each script it names, for `render` to check is a file in the package once
 * the render returns.
 */
function facts(office: OfficeInfo, declared: Declared, launch: LaunchProfile, toolsFolder: string | undefined, scripts: Array<string>): UnitFacts {
  const what = `user unit ${declared.unit.id} of package ${declared.owner}`;

  return {
    office: { ...office },
    dir: declared.dir,
    launch: (script) => {
      scripts.push(script);

      return packageLaunch(launch, office, declared.dir, script);
    },
    executable(tool, bin = tool.bin[0]) {
      if (!declared.unit.tools.some(claim => claim.name === tool.name && claim.bin.includes(bin))) {
        throw new PackageError({ message: `${what}: tool ${tool.name}'s ${bin} isn't in its restartWhenChanged` });
      }

      if (toolsFolder === undefined) {
        throw new PackageError({ message: `${what}: the office's tools aren't applied yet; office up installs them` });
      }

      return join(activeBin(toolsFolder), bin);
    },
  };
}

type Rendered = { ok: true; desired: Desired } | { ok: false; problem: string; refused?: true };

const attempt = <A>(run: () => A) => Effect.try({ try: run, catch: error => error });

/**
 * Renders a declared unit and measures its launch inputs; a problem when a tool isn't the verified
 * applied release or a file is missing, or, `refused` even while the unit runs, when the text reaches other units.
 */
const render = Effect.fnUntraced(function* ({ office, entries, machine }: UnitInputs, declared: Declared) {
  const fs = yield* FileSystem.FileSystem;
  const what = `user unit ${declared.unit.id} of package ${declared.owner}`;
  const { unit, dir } = declared;

  return yield* Effect.gen(function* () {
    const inputs: Array<Array<string>> = [];
    // Only a unit that names tools reads where they are and what is applied, once.
    const toolsFolder = unit.tools.length > 0 ? Option.getOrUndefined(yield* readLocation(office.dir))?.tools : undefined;
    const applied = toolsFolder === undefined ? undefined : { folder: toolsFolder, record: yield* readRecord(toolsFolder) };

    if (unit.tools.length > 0) {
      for (const tool of unit.tools) {
        for (const bin of tool.bin) {
          const resolved = applied === undefined ? { status: "missing" as const } : yield* resolveTool(applied.record, applied.folder, tool, bin);

          if (resolved.status === "drifted") {
            return { ok: false, problem: `${what}: ${resolved.message}` } satisfies Rendered;
          }

          if (resolved.status !== "ready") {
            return { ok: false, problem: `${what}: tool ${tool.name} is ${resolved.status === "upgrade-pending" ? `${resolved.version}, below ${tool.minimum}` : "not applied"} yet; office up installs it` } satisfies Rendered;
          }
          inputs.push(["tool", tool.name, bin, resolved.identity]);
        }
      }
    }

    for (const file of unit.files) {
      inputs.push(["file", file, unitSha256(yield* fs.readFile(yield* packageFile(dir, file, what)))]);
    }
    const scripts: Array<string> = [];
    const known = facts(office, declared, yield* launchProfile(office, machine), toolsFolder, scripts);
    const { render } = unit;
    const rendered = render === undefined ? utf8.decode(yield* fs.readFile(yield* packageFile(dir, unit.file ?? "", what))) : yield* attempt(() => render(known, entries));

    const text = typeof rendered === "string" ? rendered : yield* rendered;

    for (const script of scripts) {
      yield* packageFile(dir, script, what);
    }

    if (scripts.length) {
      inputs.push(["host environment", yield* machine.environmentDigest()]);
    }

    if (text.trim() === "" || text.includes("\0")) {
      return { ok: false, problem: `${what}: its unit text must be the unit file's contents` } satisfies Rendered;
    }
    const broadens = installProblem(text);

    if (broadens !== undefined) {
      return { ok: false, problem: `${what}: ${broadens}`, refused: true } satisfies Rendered;
    }
    const sha256 = unitSha256(text);

    return { ok: true, desired: { ...declared, text, sha256, revision: unitSha256(JSON.stringify([sha256, inputs])), facts: known } } satisfies Rendered;
  }).pipe(anyFailure, Effect.catch((error): Effect.Effect<Rendered> => Effect.succeed({ ok: false, problem: `${what}: ${messageOf(error)}` })));
});

/** What a run reaches: the unit folder and the receipts' folder. */
type UnitsContext = { dir: string; receipts: string };

const unitState = (name: string) => Effect.gen(function* () {
  return yield* (yield* UserSystemd).state(name);
});

const contextOf = Effect.fnUntraced(function* (machineData: string) {
  return { dir: yield* unitFolder, receipts: receiptsDir(machineData) } satisfies UnitsContext;
});

/**
 * Refuses, before anything changes, the declarations office can't use (`problems`) and every
 * destination it doesn't own: the units declared and those the receipts hold.
 */
const refuseUnowned = Effect.fnUntraced(function* ({ dir }: UnitsContext, declared: ReadonlyArray<Declared>, receipts: ReadonlyMap<string, Receipt>, problems: ReadonlyArray<string>) {
  const names = new Map<string, string | undefined>([...receipts.keys()].map(name => [name, undefined]));
  const refused = [...problems];

  for (const unit of declared) {
    names.set(unit.name, unit.owner);
  }

  for (const [name, owner] of names) {
    const receipt = receipts.get(name);

    if (owner !== undefined && receipt !== undefined && receipt.owner !== owner) {
      refused.push(`${name} belongs to package ${receipt.owner}, not ${owner}`);
      continue;
    }

    const state = yield* unitState(name);
    const problem = yield* ownershipProblem(dir, name, receipt?.sha256, state);

    if (problem !== undefined) {
      refused.push(problem);
    }
  }

  if (refused.length > 0) {
    return yield* new PackageError({ message: `packages' user units: ${refused.join("; ")}` });
  }
});

/** The run's context, and the units declared and the receipts held, once `refuseUnowned` let them through. */
const admit = Effect.fnUntraced(function* (inputs: UnitInputs) {
  const context = yield* contextOf(inputs.machineData);
  const { units, problems } = declaredUnits(inputs.office, inputs.entries);
  const receipts = yield* readReceipts(inputs.office, context.receipts);

  yield* refuseUnowned(context, units, receipts, problems);

  return { context, units, receipts };
});

const requireConsent = (machine: HostMachine) => machine.consented ? Effect.void : Effect.fail(new PackageError({ message: "Package user units require machine consent; run office setup (unattended: office setup --manage-machine)" }));

/** What `up` refuses before it starts any service: declarations office can't use and destinations it doesn't own. */
export const precheckUnits = Effect.fn("units.precheckUnits")(function* (inputs: UnitInputs) {
  const { units } = yield* admit(inputs);
  if (units.length) {
    yield* requireConsent(inputs.machine);
  }
});

/** Whether the package's probe, if any, says the unit's main process `pid` serves; a probe that throws says no. */
const serves = (unit: UserUnit, pid: number, known: UnitFacts) => {
  const { ready } = unit;

  if (ready === undefined) {
    return Effect.succeed(true);
  }

  return Effect.tryPromise(async () => await ready({ pid, facts: known }) === true).pipe(Effect.orElseSucceed(() => false));
};

/** The main process a look verified, by PID and systemd invocation. */
type Served = { pid: number; invocation: string };

/**
 * One look at `desired`: its main process when systemd runs it from exactly the recorded file, with
 * no drop-in or pending reload, under an invocation `accepts` takes, and the package's probe, if any,
 * says serves; undefined unless a second look finds the same process and invocation.
 */
const observe = Effect.fnUntraced(function* ({ dir }: UnitsContext, desired: Desired, accepts: (invocation: string) => boolean) {
  const path = join(dir, desired.name);
  const settled = (state: UnitState) => state.active === "active" && state.pid > 0 && state.invocation !== "" && !state.stale && state.fragment === path && state.dropIns === "";
  const state = yield* unitState(desired.name);

  if (!settled(state) || !accepts(state.invocation) || !(yield* serves(desired.unit, state.pid, desired.facts))) {
    return undefined;
  }
  const after = yield* unitState(desired.name);

  return settled(after) && after.pid === state.pid && after.invocation === state.invocation ? { pid: state.pid, invocation: state.invocation } satisfies Served : undefined;
});

/** Looks until `observe` verifies the unit; undefined when it fails or doesn't in time. */
const ready = (context: UnitsContext, desired: Desired, accepts: (invocation: string) => boolean, wait: Patience) => Effect.gen(function* () {
  const served = yield* observe(context, desired, accepts);

  if (served !== undefined) {
    return { served, done: true };
  }

  return { served, done: (yield* unitState(desired.name)).active === "failed" };
}).pipe(
  Effect.repeat({ schedule: Schedule.spaced(wait.interval), times: wait.attempts - 1, until: look => look.done }),
  Effect.map(look => look.served),
);

/** What one unit's step said, and which of `Reconciled`'s lists it goes in: done (and verified ready), pending an upgrade, or the failure. */
type Step = ["lines", string, number] | ["pending" | "failed", string];

/**
 * Why a running unit isn't current: its definition changed, its launch inputs differ from the
 * revision last verified (`applied`), or no verified revision vouches for its process.
 */
function pendingDetail(pid: number, changed: boolean, applied: string | undefined, revision: string): string {
  if (changed || (applied !== undefined && applied !== revision)) {
    return `its ${changed ? "definition" : "launch inputs"} changed while it runs as PID ${pid}; office up --upgrade applies them`;
  }

  return `it runs as PID ${pid}, a process office didn't start and verify; office up --upgrade restarts and verifies it`;
}

/** What a running, verified unit that only awaits systemd's reload of its unchanged file says. */
function staleDetail(pid: number): string {
  return `systemd needs a reload of its unchanged definition while it runs as PID ${pid}; office up --upgrade reloads it and checks it again`;
}

/** Brings one rendered unit to its desired state, as the module comment says. */
const apply = Effect.fnUntraced(function* (context: UnitsContext, desired: Desired, receipt: Receipt | undefined, { upgrade, wait, expected }: { upgrade: boolean; wait: Patience; expected?: Served }) {
  const { dir } = context;
  const systemd = yield* UserSystemd;
  const state = yield* systemd.state(desired.name);
  const changed = receipt === undefined || receipt.sha256 !== desired.sha256 || !(yield* unitPresent(dir, desired.name));
  const current = !changed && receipt.applied === desired.revision && receipt.invocation === state.invocation;
  const up = running(state);
  const activation = Effect.flatMap(systemd.state(desired.name), now => activationProblem(dir, desired.name, desired.sha256, now));
  const unreadyNow = Effect.map(systemd.state(desired.name), now => unready(desired.name, now));

  const sameProcess = (now: UnitState, prior: Served) => now.active === "active" && now.pid === prior.pid && now.invocation === prior.invocation;
  if (expected && (!sameProcess(state, expected) || state.stale || state.enabled !== "enabled")) {
    return ["failed", `${desired.name}: running unit changed before upgrade`] satisfies Step;
  }
  if (up && current && !expected) {
    // Systemd's view is stale though the file is office's bytes (touched, or a drop-in removed): only --upgrade reloads, then checks again.
    if (state.stale && !upgrade) {
      return ["pending", `${desired.name}: ${staleDetail(state.pid)}`] satisfies Step;
    }

    if (state.enabled !== "enabled") {
      yield* enableUnit(desired.name);
    } else if (state.stale) {
      yield* systemd.reload;
    }
    const problem = yield* activation;

    if (problem !== undefined) {
      return ["failed", problem] satisfies Step;
    }
    const served = yield* ready(context, desired, invocation => invocation === receipt.invocation, wait);

    return (served === undefined ? ["failed", yield* unreadyNow] : ["lines", `${desired.name}: unchanged, ready as PID ${served.pid}`, served.pid]) satisfies Step;
  }

  if (up && !upgrade) {
    return ["pending", `${desired.name}: ${pendingDetail(state.pid, changed, receipt?.applied, desired.revision)}`] satisfies Step;
  }

  if (up && process.platform === "linux") {
    const groups = yield* (yield* FileSystem.FileSystem).readFileString("/proc/self/cgroup");
    if (groups.split(/[/\n]/).includes(desired.name)) {
      return ["failed", `${desired.name}: refusing to restart the caller's unit; run from an outside terminal`] satisfies Step;
    }
  }
  const enable = state.enabled !== "enabled";
  // Before anything starts, the receipt stops vouching for a process: only a verified one gets it back.
  const unverified: Receipt = { owner: desired.owner, sha256: desired.sha256 };

  if (changed) {
    if (expected && receipt) {
      yield* saveReceipt(context.receipts, desired.name, { owner: receipt.owner, sha256: receipt.sha256 });
    }
    yield* receiptFolder(context.receipts);
    yield* writeUnit(dir, desired.name, desired.text, { enable, record: sha256 => writeReceipt(context.receipts, desired.name, { ...unverified, sha256 }) });
  } else {
    yield* saveReceipt(context.receipts, desired.name, unverified);

    if (enable) {
      yield* enableUnit(desired.name);
    } else if (state.stale) {
      yield* systemd.reload;
    }
  }

  const problem = yield* activation;

  if (problem !== undefined) {
    return ["failed", problem] satisfies Step;
  }
  if (expected) {
    if (!sameProcess(yield* systemd.state(desired.name), expected)) {
      return ["failed", `${desired.name}: running unit changed before restart`] satisfies Step;
    }
    yield* systemd.tryRestart(desired.name);
  } else {
    yield* (up ? systemd.restart(desired.name) : systemd.start(desired.name));
  }
  const served = yield* ready(context, desired, invocation => !up || invocation !== state.invocation, wait);

  if (served === undefined) {
    return ["failed", yield* unreadyNow] satisfies Step;
  }
  yield* saveReceipt(context.receipts, desired.name, { ...unverified, applied: desired.revision, invocation: served.invocation });

  return ["lines", `${desired.name}: ${up ? "restarted" : "started"}${changed ? " with its new definition" : ""}, ready as PID ${served.pid}`, served.pid] satisfies Step;
});

/** A handle for the command owner's live invocation. Its baseline precedes the package's upgrade. */
export const runningUnit = Effect.fn("units.runningUnit")(function* (inputs: AppliedInputs, id: string, { patience: wait = patience }: UnitsRun = {}) {
  const owner = inputs.caller;
  const { units: [declared], problems } = declaredUnits(inputs.office, inputs.entries, { owner, id });
  if (!declared) {
    return yield* new PackageError({ message: `Package ${owner} has no user unit ${id}` });
  }

  const context = yield* contextOf(inputs.machineData);
  const { name } = declared;
  const manager = yield* UserSystemd;
  const state = yield* manager.state(name);
  if (!running(state) || state.pid <= 0) {
    return undefined;
  }
  const inspect = Effect.fnUntraced(function* () {
    const receipt = (yield* readReceipts(inputs.office, context.receipts)).get(name);
    if (!receipt || !(yield* unitPresent(context.dir, name))) {
      return yield* new PackageError({ message: `${name}: missing recorded unit; run office up --upgrade` });
    }
    const problem = yield* activationProblem(context.dir, name, receipt.sha256, yield* manager.state(name));
    if (problem || problems.length) {
      return yield* new PackageError({ message: problem ?? problems.join("; ") });
    }
    const rendered = yield* render(inputs, declared);
    if (!rendered.ok) {
      return yield* new PackageError({ message: rendered.problem });
    }
    return { desired: rendered.desired, receipt };
  });
  const baseline = yield* Effect.result(inspect());
  const expected = { pid: state.pid, invocation: state.invocation };
  const handle: RunningUnit = {
    pid: state.pid,
    applyUpgrade: () => Effect.gen(function* () {
      yield* requireConsent(inputs.machine);
      if (Result.isFailure(baseline)) {
        return yield* baseline.failure;
      }
      const before = baseline.success;
      if (state.active !== "active" || !expected.invocation || before.receipt.invocation !== expected.invocation) {
        return yield* new PackageError({ message: `${name}: unverified running process; run office up --upgrade` });
      }
      if (state.stale || state.enabled !== "enabled" || before.receipt.applied !== before.desired.revision || before.receipt.sha256 !== before.desired.sha256) {
        return yield* new PackageError({ message: `${name}: a change was already pending when the handle was taken; take the handle before the upgrade or run office up --upgrade` });
      }
      const { desired, receipt } = yield* inspect();
      if (receipt.applied !== before.receipt.applied || receipt.sha256 !== before.receipt.sha256 || receipt.invocation !== expected.invocation) {
        return yield* new PackageError({ message: `${name}: recorded unit changed since the handle was taken; run office up --upgrade` });
      }
      const [kind, detail, pid] = yield* apply(context, desired, receipt, { upgrade: true, expected, wait });
      if (kind !== "lines") {
        return yield* new PackageError({ message: detail });
      }
      return { pid };
    }).pipe(Effect.provideService(UserSystemd, manager)),
  };
  return handle;
});

function unready(name: string, state: UnitState): string {
  return `${name} is ${state.active}${state.pid > 0 ? ` as PID ${state.pid}` : ""}${state.stale ? ", with a reload pending," : ""} but not ready; its change stays pending; see journalctl --user -u ${name}`;
}


/** What `up`'s part did and verified, what waits for `--upgrade` or a verified tool, and what failed; any failure fails up after the rest is said. */
export type Reconciled = { lines: Array<string>; pending: Array<string>; failed: Array<string> };

/** `up`'s part, after `precheckUnits` let the run through: removes units no package wants, then installs, holds or upgrades the rest. */
export const reconcileUnits = Effect.fn("units.reconcileUnits")(function* (inputs: UnitInputs, { upgrade, patience: wait = patience }: UnitsRun & { upgrade: boolean }) {
  const { context, units, receipts } = yield* admit(inputs);
  const result: Reconciled = { lines: [], pending: [], failed: [] };

  for (const name of receipts.keys()) {
    if (units.some(unit => unit.name === name)) {
      continue;
    }

    yield* anyFailure(Effect.gen(function* () {
      yield* removeUnit(context.dir, name);
      yield* dropReceipt(context.receipts, name);
    })).pipe(Effect.match({
      onSuccess: () => result.lines.push(`${name}: removed, as no package wants it`),
      onFailure: error => result.failed.push(messageOf(error)),
    }));
  }

  for (const declared of units) {
    const rendered = yield* render(inputs, declared);

    if (!rendered.ok) {
      if (rendered.refused === undefined && running(yield* unitState(declared.name))) {
        result.pending.push(`${declared.name}: held at its running process, as ${rendered.problem}`);
      } else {
        result.failed.push(rendered.problem);
      }
      continue;
    }

    yield* anyFailure(apply(context, rendered.desired, receipts.get(declared.name), { upgrade, wait })).pipe(Effect.match({
      onSuccess: ([kind, line]) => result[kind].push(line),
      onFailure: error => result.failed.push(messageOf(error)),
    }));
  }

  return result;
});

/**
 * `down`'s part: stops, disables and removes every unit a receipt holds, each on its own. A unit it
 * can't remove keeps its receipt and is a failure; the others go. Succeeds with the lines and failures.
 */
export const removeUnits = Effect.fn("units.removeUnits")(function* (office: Pick<OfficeInfo, "name">, machineData: string) {
  const context = yield* contextOf(machineData);
  const lines: Array<string> = [];
  const failed: Array<string> = [];

  for (const read of yield* receiptFiles(office, context.receipts)) {
    if ("problem" in read) {
      failed.push(read.problem);
      continue;
    }
    const { name, receipt } = read;

    yield* anyFailure(Effect.gen(function* () {
      const problem = yield* ownershipProblem(context.dir, name, receipt.sha256, yield* unitState(name));

      if (problem !== undefined) {
        return yield* new PackageError({ message: problem });
      }
      yield* removeUnit(context.dir, name);
      yield* dropReceipt(context.receipts, name);
    })).pipe(Effect.match({
      onSuccess: () => lines.push(`${name}: removed`),
      onFailure: error => failed.push(messageOf(error)),
    }));
  }

  return { lines, failed };
});

/** What `office check` says of each unit: installed as written, running the verified revision and invocation, and ready by the same look `up` takes. Changes nothing. */
export const unitStatus = Effect.fn("units.unitStatus")(function* (inputs: UnitInputs) {
  const fs = yield* FileSystem.FileSystem;
  const { units, problems } = declaredUnits(inputs.office, inputs.entries);
  const context = yield* contextOf(inputs.machineData);
  const receipts = yield* readReceipts(inputs.office, context.receipts);
  const { dir } = context;
  const results: Array<Problem> = [];
  const report = (ok: boolean | "warn", name: string, detail: string) => results.push({ level: ok === true ? "passed" : ok === "warn" ? "warning" : "failed", message: `${name}: ${detail}` });

  for (const problem of problems) {
    report(false, "user units", problem);
  }

  for (const declared of units) {
    const receipt = receipts.get(declared.name);
    const state = yield* unitState(declared.name);
    const problem = yield* ownershipProblem(dir, declared.name, receipt?.sha256, state);
    const rendered = yield* render(inputs, declared);

    if (problem !== undefined) {
      report(false, declared.name, problem);
    } else if (receipt === undefined || !(yield* fs.exists(join(dir, declared.name)).pipe(Effect.orElseSucceed(() => false)))) {
      report(false, declared.name, "not installed; run office up");
    } else if (!rendered.ok) {
      report(false, declared.name, rendered.problem);
    } else if (!running(state)) {
      report(false, declared.name, "not active; run office up");
    } else if (receipt.sha256 !== rendered.desired.sha256 || receipt.applied !== rendered.desired.revision || receipt.invocation !== state.invocation) {
      report("warn", declared.name, pendingDetail(state.pid, receipt.sha256 !== rendered.desired.sha256, receipt.applied, rendered.desired.revision));
    } else if (state.stale) {
      report("warn", declared.name, staleDetail(state.pid));
    } else {
      const served = yield* observe(context, rendered.desired, invocation => invocation === receipt.invocation);

      if (served !== undefined) {
        report(true, declared.name, `active and ready as PID ${served.pid}`);
        continue;
      }
      const now = yield* unitState(declared.name);

      report(false, declared.name, `${now.active} as PID ${now.pid}${now.stale ? " with a reload pending" : ""}, but not ready; see journalctl --user -u ${declared.name}`);
    }
  }

  for (const name of receipts.keys()) {
    if (!units.some(unit => unit.name === name)) {
      report(false, name, "no package wants it; office up removes it");
    }
  }

  return results;
});
