// Packages' native systemd user units (`systemd.userUnits.add` from `@office/systemd`). Each unit is `office-<office>-pkg-<package>.<id>.service`; its text is the
// package's own, shipped or rendered here from the office's and machine's facts.
//
// One receipt per destination in the office's state (`<state>/systemd/<unit>.json`) records its
// owner, the SHA-256 of the bytes office wrote (the writer's hash: src/features/systemd/user-units.ts), and the
// revision last verified ready with the systemd invocation that served it: those bytes with the
// identities of the tools and files the unit names in `restartWhenChanged`. So:
//
// - Plain `up` installs and starts a missing or stopped unit, leaves a running current one alone
//   (no reload, no restart), and reports a running unit whose definition or launch inputs changed,
//   or whose invocation isn't the verified one (systemd or someone else restarted it), or whose
//   unchanged file systemd needs to reload; `--upgrade` reloads that one and checks it again, no restart.
// - `up --upgrade` writes a changed definition and reloads before restarting; a change to launch
//   inputs alone restarts without rewriting the unit or reloading, unless systemd still needs one.
// - The receipt drops its verified revision before office starts or restarts a unit. A unit is
//   ready once systemd runs a new main process from exactly the recorded file, with no drop-in or
//   pending reload, and the package's probe, if any, answers that same process; only then does
//   its receipt take the new revision and invocation.
// - A unit whose tool isn't the verified applied release is held when running and refused otherwise.
// - A unit no package wants any more, and every unit on `office down`, is stopped, disabled and
//   removed.
//
// Ownership is checked for every destination before anything changes; one problem stops the run.
import { join, relative } from "node:path";

import { Effect, FileSystem, type PlatformError, Schedule, Schema } from "effect";

import { systemd, type UnitFacts, type UnitToolClaim, type UserUnit } from "../../../packages/systemd/handles.ts";
import { activeBin, readRecord, resolveIn, type AppliedRecord } from "../../../packages/tools/applied-legacy.ts";
import type { Entries } from "../../../sdk/index.ts";
import type { MachineClaims } from "../mise-integration/projection.ts";
import { officeInfo } from "../../lifecycle-inputs.ts";
import { type Office, OfficeError } from "../../office.ts";
import { type LaunchProfile, launchProfile, packageLaunch } from "./package-launch.ts";
import { decode } from "../../parse.ts";
import { atomicWrite } from "../../lib/atomic-write.ts";
import { plain } from "../../lib/plain.ts";
import { unitDir } from "./systemd.ts";
import { activationProblem, enableUnit, installProblem, ownershipProblem, removeUnit, running, type UnitManager, unitPresent, unitSha256, type UnitState, userManager, writeUnit } from "./user-units.ts";
import { toolsState } from "../tools/applied.ts";

/** A destination's receipt: who owns it, the bytes office wrote, and the revision last verified ready, with the invocation that served it. */
export type Receipt = { owner: string; sha256: string; applied?: string; invocation?: string };

const Sha256Text = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const ReceiptFile = Schema.Struct({ owner: Schema.String, sha256: Sha256Text, applied: Schema.optionalKey(Sha256Text), invocation: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))) });

/** How long a started unit gets to serve. */
type Patience = { attempts: number; interval: number };

const patience: Patience = { attempts: 60, interval: 500 };

/** What the lifecycle runs against; tests give a fake manager and short patience. */
export type UnitsRun = { manager?: UnitManager; patience?: Patience };

/** What the units read of a gathered package: its name, folder and tool claims. */
export type UnitPackage = {
  readonly entry: { readonly name: string };
  readonly dir: string;
  readonly claims: Pick<MachineClaims, "required" | "provided">;
};

/** What the units read of a gathering: the registries' entries and the packages whose setup ran. */
export type UnitInputs = { readonly entries: Entries; readonly packages: readonly UnitPackage[] };

/** A unit a selected package declares, before rendering. */
type Declared = { owner: string; name: string; dir: string; unit: UserUnit };

/** A declared unit rendered: its text, the identity of its launch inputs, and the revision both make. */
type Desired = Declared & { text: string; sha256: string; revision: string; facts: UnitFacts };

function unitName(office: Pick<Office, "name">, owner: string, id: string): string {
  return `office-${office.name}-pkg-${owner}.${id}.service`;
}

function receiptsDir(office: Pick<Office, "state">): string {
  return join(office.state, "systemd");
}

const fsFailure = (error: PlatformError.PlatformError) => new OfficeError({ message: error.message });

const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** `effect` failing with anything plain code under it threw, for a step whose every failure is a line. */
const anyFailure = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, unknown, R> => effect.pipe(Effect.catchDefect(defect => Effect.fail(defect)));

const receiptFolder = Effect.fnUntraced(function* (office: Pick<Office, "state">) {
  const fs = yield* FileSystem.FileSystem;
  const dir = receiptsDir(office);
  const info = yield* fs.lstat(dir).pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)), Effect.mapError(fsFailure));

  if (info === undefined) return undefined;

  if (info.type !== "Directory") return yield* new OfficeError({ message: `${dir} is a link or not a folder, so office doesn't read unit receipts through it; move it aside` });

  return dir;
});

/** The package a receipt file names, when it is a unit receipt of this office's namespace. */
function receiptOwner(office: Pick<Office, "name">, file: string): string | undefined {
  const prefix = `office-${office.name}-pkg-`;

  if (!file.startsWith(prefix)) return undefined;

  return /^([a-z0-9][a-z0-9-]*)\.[a-z0-9][a-z0-9-]{0,47}\.service\.json$/.exec(file.slice(prefix.length))?.[1];
}

/**
 * Every receipt in the office's state, by unit name. Anything else in the folder, a receipt outside
 * this office's package namespace, one that isn't a regular file, or one naming another owner than
 * its name, stops the caller before it reaches any unit.
 */
export const readReceipts = Effect.fn("units.readReceipts")(function* (office: Pick<Office, "name" | "state">) {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* receiptFolder(office);
  const receipts = new Map<string, Receipt>();

  if (dir === undefined) return receipts;

  for (const file of yield* fs.readDirectory(dir).pipe(Effect.mapError(fsFailure))) {
    const path = join(dir, file);
    const owner = receiptOwner(office, file);

    if (owner === undefined) return yield* new OfficeError({ message: `${path} isn't a receipt of a unit of office ${office.name}'s packages; move it aside` });

    if ((yield* fs.lstat(path).pipe(Effect.mapError(fsFailure))).type !== "File") return yield* new OfficeError({ message: `${path} is a link or not a regular file; move it aside` });
    const text = yield* fs.readFile(path).pipe(Effect.map(bytes => utf8.decode(bytes)), Effect.orElseSucceed(() => undefined));
    const parsed = text === undefined ? undefined : decode(Schema.fromJsonString(ReceiptFile), text);

    if (parsed === undefined || !parsed.ok || parsed.value.owner !== owner) return yield* new OfficeError({ message: `${path} isn't a unit receipt office can read; restore it or move it aside` });
    receipts.set(file.slice(0, -".json".length), parsed.value);
  }

  return receipts;
});

/** Writes a receipt whole; plain, as `writeUnit` records through it at once. `receiptFolder` checks the folder first. */
function writeReceipt(office: Pick<Office, "state">, name: string, receipt: Receipt): void {
  atomicWrite(join(receiptsDir(office), `${name}.json`), `${JSON.stringify(receipt, null, 2)}\n`);
}

const saveReceipt = Effect.fnUntraced(function* (office: Pick<Office, "state">, name: string, receipt: Receipt) {
  yield* receiptFolder(office);
  yield* plain(() => writeReceipt(office, name, receipt));
});

const dropReceipt = Effect.fnUntraced(function* (office: Pick<Office, "state">, name: string) {
  const fs = yield* FileSystem.FileSystem;

  yield* fs.remove(join(receiptsDir(office), `${name}.json`), { force: true }).pipe(Effect.mapError(fsFailure));
});

const packageFile = Effect.fnUntraced(function* (dir: string, file: string, what: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = join(dir, file);
  const info = yield* fs.stat(path).pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)));
  const inside = info?.type === "File" && !relative(yield* fs.realPath(dir), yield* fs.realPath(path)).startsWith("..");

  if (!inside) return yield* new OfficeError({ message: `${what}: ${file} must be a file inside the package` });

  return path;
});

function declaresTool(item: UnitPackage, tool: UnitToolClaim): boolean {
  const { required, provided } = item.claims;
  const covers = (bin: readonly string[]) => tool.bin.every(name => bin.includes(name));

  return required.some(claim => claim.name === tool.name && claim.minimum === tool.minimum && covers(claim.bin))
    || provided.some(claim => claim.name === tool.name && tool.minimum === undefined && covers(claim.bin));
}

/** The units packages declare, and a problem for each declaration office can't use. */
type Declarations = { units: Declared[]; problems: string[] };

/** The units the office's packages declare. */
function declaredUnits(office: Office, gathered: UnitInputs): Declarations {
  const units: Declared[] = [];
  const problems: string[] = [];

  for (const { value, owner } of gathered.entries(systemd.userUnits)) {
    const item = gathered.packages.find(found => found.entry.name === owner);
    const name = unitName(office, owner, value.id);

    if (item === undefined) continue;

    for (const tool of value.tools) {
      if (!declaresTool(item, tool)) problems.push(`package ${owner}: user unit ${value.id} restarts with tool ${tool.name}, which the package doesn't require or provide with that handle; pass the handle its tools.require or tools.provide returned`);
    }

    units.push({ owner, name, dir: item.dir, unit: value });
  }

  return { units, problems };
}

function resolveTool(record: AppliedRecord, folder: string, tool: UnitToolClaim, bin: string) {
  const name = record.tools[tool.name] === undefined ? Object.keys(record.tools).find(key => record.tools[key].names.includes(tool.name)) : tool.name;
  const applied = name === undefined ? undefined : record.tools[name];

  if (applied === undefined) return { status: "missing" } as const;

  return resolveIn(record, { name: tool.name, minimum: tool.minimum ?? applied.version, bin }, folder);
}

/**
 * What a declared unit's render and probe know. `launch` runs inside the package's synchronous
 * render, so it records each script it names, for `render` to check is a file in the package once
 * the render returns.
 */
function facts(office: Office, declared: Declared, launch: LaunchProfile, scripts: string[]): UnitFacts {
  const what = `user unit ${declared.unit.id} of package ${declared.owner}`;

  return {
    office: officeInfo(office),
    dir: declared.dir,
    launch: (script) => {
      scripts.push(script);

      return packageLaunch(launch, office, declared.dir, script);
    },
    executable(tool, bin = tool.bin[0]) {
      if (!declared.unit.tools.some(claim => claim.name === tool.name && claim.bin.includes(bin))) throw new OfficeError(`${what}: tool ${tool.name}'s ${bin} isn't in its restartWhenChanged`);

      return join(activeBin(toolsState(office)), bin);
    },
  };
}

type Rendered = { ok: true; desired: Desired } | { ok: false; problem: string; refused?: true };

/**
 * Renders a declared unit and measures its launch inputs; a problem when a tool isn't the verified
 * applied release or a file is missing, or, `refused` even while the unit runs, when the text reaches other units.
 */
const render = Effect.fnUntraced(function* (office: Office, declared: Declared) {
  const fs = yield* FileSystem.FileSystem;
  const what = `user unit ${declared.unit.id} of package ${declared.owner}`;
  const { unit, dir } = declared;
  const attempt = <A>(run: () => A) => Effect.try({ try: run, catch: error => error });

  return yield* Effect.gen(function* () {
    const inputs: string[][] = [];

    if (unit.tools.length > 0) {
      const folder = toolsState(office);
      const record = yield* attempt(() => readRecord(folder));

      for (const tool of unit.tools) {
        for (const bin of tool.bin) {
          const resolved = yield* attempt(() => resolveTool(record, folder, tool, bin));

          if (resolved.status === "drifted") return { ok: false, problem: `${what}: ${resolved.message}` } satisfies Rendered;

          if (resolved.status !== "ready") return { ok: false, problem: `${what}: tool ${tool.name} is ${resolved.status === "upgrade-pending" ? `${resolved.version}, below ${tool.minimum}` : "not applied"} yet; office up installs it` } satisfies Rendered;
          inputs.push(["tool", tool.name, bin, resolved.identity]);
        }
      }
    }

    for (const file of unit.files) inputs.push(["file", file, unitSha256(yield* fs.readFile(yield* packageFile(dir, file, what)))]);
    const scripts: string[] = [];
    const known = facts(office, declared, yield* launchProfile(), scripts);
    const { render } = unit;
    const text = render === undefined ? utf8.decode(yield* fs.readFile(yield* packageFile(dir, unit.file ?? "", what))) : yield* attempt(() => render(known));

    for (const script of scripts) yield* packageFile(dir, script, what);

    if (text.trim() === "" || text.includes("\0")) return { ok: false, problem: `${what}: its unit text must be the unit file's contents` } satisfies Rendered;
    const broadens = installProblem(text);

    if (broadens !== undefined) return { ok: false, problem: `${what}: ${broadens}`, refused: true } satisfies Rendered;
    const sha256 = unitSha256(text);

    return { ok: true, desired: { ...declared, text, sha256, revision: unitSha256(JSON.stringify([sha256, inputs])), facts: known } } satisfies Rendered;
  }).pipe(anyFailure, Effect.catch((error): Effect.Effect<Rendered> => Effect.succeed({ ok: false, problem: `${what}: ${messageOf(error)}` })));
});

/** What a run reaches: the office, the user manager and the folder its units are in. */
type UnitsContext = { office: Office; manager: UnitManager; dir: string };

const unitState = (manager: UnitManager, name: string) => plain(() => manager.state(name));

const manage = (manager: UnitManager, args: readonly string[]) => plain(() => manager.run(args));

/**
 * Refuses, before anything changes, the declarations office can't use (`problems`) and every
 * destination it doesn't own: the units declared and those the receipts hold.
 */
const refuseUnowned = Effect.fnUntraced(function* ({ manager, dir }: UnitsContext, declared: readonly Declared[], receipts: ReadonlyMap<string, Receipt>, problems: readonly string[]) {
  const names = new Map<string, string | undefined>([...receipts.keys()].map(name => [name, undefined]));
  const refused = [...problems];

  for (const unit of declared) names.set(unit.name, unit.owner);

  for (const [name, owner] of names) {
    const receipt = receipts.get(name);

    if (owner !== undefined && receipt !== undefined && receipt.owner !== owner) {
      refused.push(`${name} belongs to package ${receipt.owner}, not ${owner}`);
      continue;
    }

    const state = yield* unitState(manager, name);
    const problem = yield* plain(() => ownershipProblem(dir, name, receipt?.sha256, state));

    if (problem !== undefined) refused.push(problem);
  }

  if (refused.length > 0) return yield* new OfficeError({ message: `packages' user units: ${refused.join("; ")}` });
});

/** The run's context, and the units declared and the receipts held, once `refuseUnowned` let them through. */
const admit = Effect.fnUntraced(function* (office: Office, gathered: UnitInputs, manager: UnitManager) {
  const context: UnitsContext = { office, manager, dir: yield* plain(() => unitDir()) };
  const { units, problems } = declaredUnits(office, gathered);
  const receipts = yield* readReceipts(office);

  yield* refuseUnowned(context, units, receipts, problems);

  return { context, units, receipts };
});

/** What `up` refuses before it starts any service: declarations office can't use and destinations it doesn't own. */
export const precheckUnits = Effect.fn("units.precheckUnits")(function* (office: Office, gathered: UnitInputs, { manager = userManager }: UnitsRun = {}) {
  yield* admit(office, gathered, manager);
});

/** Whether the package's probe, if any, says the unit's main process `pid` serves; a probe that throws says no. */
const serves = (unit: UserUnit, pid: number, known: UnitFacts) => {
  const { ready } = unit;

  if (ready === undefined) return Effect.succeed(true);

  return Effect.tryPromise(async () => await ready({ pid, facts: known }) === true).pipe(Effect.orElseSucceed(() => false));
};

/** The main process a look verified, by PID and systemd invocation. */
type Served = { pid: number; invocation: string };

/**
 * One look at `desired`: its main process when systemd runs it from exactly the recorded file, with
 * no drop-in or pending reload, under an invocation `accepts` takes, and the package's probe, if any,
 * says serves; undefined unless a second look finds the same process and invocation.
 */
const observe = Effect.fnUntraced(function* ({ manager, dir }: UnitsContext, desired: Desired, accepts: (invocation: string) => boolean) {
  const path = join(dir, desired.name);
  const settled = (state: UnitState) => state.active === "active" && state.pid > 0 && state.invocation !== "" && !state.stale && state.fragment === path && state.dropIns === "";
  const state = yield* unitState(manager, desired.name);

  if (!settled(state) || !accepts(state.invocation) || !(yield* serves(desired.unit, state.pid, desired.facts))) return undefined;
  const after = yield* unitState(manager, desired.name);

  return settled(after) && after.pid === state.pid && after.invocation === state.invocation ? { pid: state.pid, invocation: state.invocation } satisfies Served : undefined;
});

/** Looks until `observe` verifies the unit; undefined when it fails or doesn't in time. */
const ready = (context: UnitsContext, desired: Desired, accepts: (invocation: string) => boolean, wait: Patience) => Effect.gen(function* () {
  const served = yield* observe(context, desired, accepts);

  if (served !== undefined) return { served, done: true };

  return { served, done: (yield* unitState(context.manager, desired.name)).active === "failed" };
}).pipe(
  Effect.repeat({ schedule: Schedule.spaced(wait.interval), times: wait.attempts - 1, until: look => look.done }),
  Effect.map(look => look.served),
);

/** What one unit's step said, and which of `Reconciled`'s lists it goes in: done (and verified ready), pending an upgrade, or the failure. */
type Step = [keyof Reconciled, string];

/**
 * Why a running unit isn't current: its definition changed, its launch inputs differ from the
 * revision last verified (`applied`), or no verified revision vouches for its process.
 */
function pendingDetail(pid: number, changed: boolean, applied: string | undefined, revision: string): string {
  if (changed || (applied !== undefined && applied !== revision)) return `its ${changed ? "definition" : "launch inputs"} changed while it runs as PID ${pid}; office up --upgrade applies them`;

  return `it runs as PID ${pid}, a process office didn't start and verify; office up --upgrade restarts and verifies it`;
}

/** What a running, verified unit that only awaits systemd's reload of its unchanged file says. */
function staleDetail(pid: number): string {
  return `systemd needs a reload of its unchanged definition while it runs as PID ${pid}; office up --upgrade reloads it and checks it again`;
}

/** Brings one rendered unit to its desired state, as the module comment says. */
const apply = Effect.fnUntraced(function* (context: UnitsContext, desired: Desired, receipt: Receipt | undefined, { upgrade, wait }: { upgrade: boolean; wait: Patience }) {
  const { office, manager, dir } = context;
  const state = yield* unitState(manager, desired.name);
  const changed = receipt === undefined || receipt.sha256 !== desired.sha256 || !(yield* plain(() => unitPresent(dir, desired.name)));
  const current = !changed && receipt.applied === desired.revision && receipt.invocation === state.invocation;
  const up = running(state);
  const activation = Effect.flatMap(unitState(manager, desired.name), now => plain(() => activationProblem(dir, desired.name, desired.sha256, now)));
  const unreadyNow = Effect.map(unitState(manager, desired.name), now => unready(desired.name, now));

  if (up && current) {
    // Systemd's view is stale though the file is office's bytes (touched, or a drop-in removed): only --upgrade reloads, then checks again.
    if (state.stale && !upgrade) return ["pending", `${desired.name}: ${staleDetail(state.pid)}`] satisfies Step;

    if (state.enabled !== "enabled") yield* plain(() => enableUnit(manager, desired.name));
    else if (state.stale) yield* manage(manager, ["daemon-reload"]);
    const problem = yield* activation;

    if (problem !== undefined) return ["failed", problem] satisfies Step;
    const served = yield* ready(context, desired, invocation => invocation === receipt.invocation, wait);

    return (served === undefined ? ["failed", yield* unreadyNow] : ["lines", `${desired.name}: unchanged, ready as PID ${served.pid}`]) satisfies Step;
  }

  if (up && !upgrade) return ["pending", `${desired.name}: ${pendingDetail(state.pid, changed, receipt?.applied, desired.revision)}`] satisfies Step;

  const enable = state.enabled !== "enabled";
  // Before anything starts, the receipt stops vouching for a process: only a verified one gets it back.
  const unverified: Receipt = { owner: desired.owner, sha256: desired.sha256 };

  if (changed) {
    yield* receiptFolder(office);
    yield* plain(() => writeUnit(manager, dir, desired.name, desired.text, { enable, record: sha256 => writeReceipt(office, desired.name, { ...unverified, sha256 }) }));
  } else {
    yield* saveReceipt(office, desired.name, unverified);

    if (enable) yield* plain(() => enableUnit(manager, desired.name));
    else if (state.stale) yield* manage(manager, ["daemon-reload"]);
  }

  const problem = yield* activation;

  if (problem !== undefined) return ["failed", problem] satisfies Step;
  yield* manage(manager, [up ? "restart" : "start", desired.name]);
  const served = yield* ready(context, desired, invocation => !up || invocation !== state.invocation, wait);

  if (served === undefined) return ["failed", yield* unreadyNow] satisfies Step;
  yield* saveReceipt(office, desired.name, { ...unverified, applied: desired.revision, invocation: served.invocation });

  return ["lines", `${desired.name}: ${up ? "restarted" : "started"}${changed ? " with its new definition" : ""}, ready as PID ${served.pid}`] satisfies Step;
});

function unready(name: string, state: UnitState): string {
  return `${name} is ${state.active}${state.pid > 0 ? ` as PID ${state.pid}` : ""}${state.stale ? ", with a reload pending," : ""} but not ready; its change stays pending; see journalctl --user -u ${name}`;
}

/** What `up`'s part did and verified, what waits for `--upgrade` or a verified tool, and what failed; any failure fails up after the rest is said. */
export type Reconciled = { lines: string[]; pending: string[]; failed: string[] };

/** `up`'s part, after the shared tools staged: removes units no package wants, then installs, holds or upgrades the rest. */
export const reconcileUnits = Effect.fn("units.reconcileUnits")(function* (office: Office, gathered: UnitInputs, { upgrade, manager = userManager, patience: wait = patience }: UnitsRun & { upgrade: boolean }) {
  const { context, units, receipts } = yield* admit(office, gathered, manager);
  const result: Reconciled = { lines: [], pending: [], failed: [] };

  for (const name of receipts.keys()) {
    if (units.some(unit => unit.name === name)) continue;

    yield* anyFailure(Effect.gen(function* () {
      yield* plain(() => removeUnit(manager, context.dir, name));
      yield* dropReceipt(office, name);
    })).pipe(Effect.match({
      onSuccess: () => result.lines.push(`${name}: removed, as no package wants it`),
      onFailure: error => result.failed.push(messageOf(error)),
    }));
  }

  for (const declared of units) {
    const rendered = yield* render(office, declared);

    if (!rendered.ok) {
      if (rendered.refused === undefined && running(yield* unitState(manager, declared.name))) result.pending.push(`${declared.name}: held at its running process, as ${rendered.problem}`);
      else result.failed.push(rendered.problem);
      continue;
    }

    yield* anyFailure(apply(context, rendered.desired, receipts.get(declared.name), { upgrade, wait })).pipe(Effect.match({
      onSuccess: ([kind, line]) => result[kind].push(line),
      onFailure: error => result.failed.push(messageOf(error)),
    }));
  }

  return result;
});

/** `down`'s part: stops, disables and removes every unit a receipt holds. */
export const removeUnits = Effect.fn("units.removeUnits")(function* (office: Office, { manager = userManager }: UnitsRun = {}) {
  const receipts = yield* readReceipts(office);
  const context: UnitsContext = { office, manager, dir: yield* plain(() => unitDir()) };

  yield* refuseUnowned(context, [], receipts, []);

  for (const name of receipts.keys()) {
    yield* plain(() => removeUnit(manager, context.dir, name));
    yield* dropReceipt(office, name);
  }

  return [...receipts.keys()].map(name => `${name}: removed`);
});

type Report = (ok: boolean | "warn", name: string, detail: string) => void;

/** What `office check` says of each unit: installed as office wrote it, running the verified revision and invocation, and ready by the same look `up` takes. Changes nothing. */
export const unitStatus = Effect.fn("units.unitStatus")(function* (office: Office, gathered: UnitInputs, report: Report, { manager = userManager }: UnitsRun = {}) {
  const fs = yield* FileSystem.FileSystem;
  const { units, problems } = declaredUnits(office, gathered);
  const receipts = yield* readReceipts(office);
  const context: UnitsContext = { office, manager, dir: yield* plain(() => unitDir()) };
  const { dir } = context;
  const say = (ok: boolean | "warn", name: string, detail: string) => Effect.sync(() => report(ok, name, detail));

  for (const problem of problems) yield* say(false, "user units", problem);

  for (const declared of units) {
    const receipt = receipts.get(declared.name);
    const state = yield* unitState(manager, declared.name);
    const problem = yield* plain(() => ownershipProblem(dir, declared.name, receipt?.sha256, state));
    const rendered = yield* render(office, declared);

    if (problem !== undefined) yield* say(false, declared.name, problem);
    else if (receipt === undefined || !(yield* fs.exists(join(dir, declared.name)).pipe(Effect.orElseSucceed(() => false)))) yield* say(false, declared.name, "not installed; run office up");
    else if (!rendered.ok) yield* say(false, declared.name, rendered.problem);
    else if (!running(state)) yield* say(false, declared.name, "not active; run office up");
    else if (receipt.sha256 !== rendered.desired.sha256 || receipt.applied !== rendered.desired.revision || receipt.invocation !== state.invocation) yield* say("warn", declared.name, pendingDetail(state.pid, receipt.sha256 !== rendered.desired.sha256, receipt.applied, rendered.desired.revision));
    else if (state.stale) yield* say("warn", declared.name, staleDetail(state.pid));
    else {
      const served = yield* observe(context, rendered.desired, invocation => invocation === receipt.invocation);
      const now = yield* unitState(manager, declared.name);

      yield* say(served !== undefined, declared.name, served === undefined ? `${now.active} as PID ${now.pid}${now.stale ? " with a reload pending" : ""}, but not ready; see journalctl --user -u ${declared.name}` : `active and ready as PID ${served.pid}`);
    }
  }

  for (const name of receipts.keys()) {
    if (!units.some(unit => unit.name === name)) yield* say(false, name, "no package wants it; office up removes it");
  }
});
