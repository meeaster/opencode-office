// What other packages import: `systemd.userUnits.add`, which a package's `setup` calls to contribute
// a native systemd user unit. The unit's own text is authoritative for ExecStart, restart policy and
// dependencies: the package either ships the file or renders it once the office's and machine's facts
// are known, at `office up`, never during setup.
import { type Effect, Schema, type Types } from "effect";
import { type AddContext, type OfficeInfo, Registry, type RegistryRef } from "@office/sdk";

/** A tool a unit runs: the handle `tools.require` or `tools.provide` returned, described by its shape. */
export type UnitTool = { readonly name: string; readonly bin: readonly string[]; readonly minimum?: string };

/** What a rendered unit and its readiness probe can know about this office and machine. */
export type UnitFacts = {
  readonly office: OfficeInfo;
  /** The package's folder, as the office delivered it. */
  readonly dir: string;
  /**
   * The `Environment=` and `ExecStart=` lines that run a script from the package's folder, with
   * the office launcher and the verified machine environment.
   */
  launch(script: string): string;
  /** A stable path to an executable of a tool in `restartWhenChanged`, which keeps naming the activated release. */
  executable(tool: UnitTool, bin?: string): string;
};

/** Whether a started unit serves: its main process and the facts it was rendered with. */
export type Ready = (probe: { readonly pid: number; readonly facts: UnitFacts }) => boolean | Promise<boolean>;

type Render = (facts: UnitFacts) => string;

type Source = { file: string; render?: never } | { render: Render; file?: never };

/**
 * What a package's `setup` passes to `systemd.userUnits.add`. The unit is installed as
 * `office-<office>-pkg-<package>.<id>.service`. `restartWhenChanged` names the tools and package
 * files the running process depends on: a change to any of them restarts it without rewriting the
 * unit. `ready` decides when a started unit serves; until it returns true the unit isn't ready.
 */
export type UserUnitOptions = Source & { id: string; restartWhenChanged?: UnitTool | string | readonly (UnitTool | string)[]; ready?: Ready };

const PackageFile = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*)*$/));

const UnitToolClaim = Schema.Struct({
  name: Schema.String,
  bin: Schema.Array(Schema.String).check(Schema.isMinLength(1)),
  minimum: Schema.optionalKey(Schema.String),
});

/** A tool a unit depends on, as registered. */
export type UnitToolClaim = typeof UnitToolClaim.Type;

const aFunction = { message: "must be a function" };

const UserUnit = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,47}$/)),
  file: Schema.optionalKey(PackageFile),
  render: Schema.optionalKey(Schema.declare((value): value is Render => typeof value === "function", aFunction)),
  ready: Schema.optionalKey(Schema.declare((value): value is Ready => typeof value === "function", aFunction)),
  files: Schema.Array(PackageFile),
  tools: Schema.Array(UnitToolClaim),
}).check(Schema.makeFilter(({ file, render }) => (file === undefined) !== (render === undefined) || "file or render: give exactly one"));

/** A unit as registered, with its source, restart inputs and optional probe. */
export type UserUnit = typeof UserUnit.Type;

type UserUnitInput = typeof UserUnit.Encoded;

const registry = Registry.define({ id: "systemd.user-units", schema: UserUnit, key: entry => entry.id, keyScope: "package" });

/** A legacy package's context, which records an entry at once. */
type RecordingContext = { add(registry: RegistryRef<UserUnitInput>, value: UserUnitInput): void };

/** Declares one native user unit of the calling package. */
function add(ctx: AddContext, options: UserUnitOptions): Effect.Effect<void>;
function add(ctx: RecordingContext, options: UserUnitOptions): void;
function add(ctx: { add(registry: RegistryRef<UserUnitInput>, value: UserUnitInput): Effect.Effect<void> | void }, { id, restartWhenChanged, file, render, ready }: UserUnitOptions): Effect.Effect<void> | void {
  const dependencies = restartWhenChanged === undefined ? [] : [restartWhenChanged].flat();
  const tools: (typeof UnitToolClaim.Encoded)[] = [];
  const files: string[] = [];

  for (const item of dependencies) {
    if (typeof item === "string") files.push(item);
    else tools.push(item.minimum === undefined ? { name: item.name, bin: [...item.bin] } : { name: item.name, bin: [...item.bin], minimum: item.minimum });
  }

  const entry: Types.Mutable<UserUnitInput> = { id, tools, files };

  if (file !== undefined) entry.file = file;

  if (render !== undefined) entry.render = render;

  if (ready !== undefined) entry.ready = ready;

  return ctx.add(registry, entry);
}

/** Declares native units from a package's `setup`. */
export const systemd = {
  userUnits: { ...registry, add },
};
