// Which tool a name stands for, from mise's own registry: a short name or an alias stands for the
// first backend the registry lists for it, the one mise prefers; a backend-qualified name stands
// for itself. Read offline from the operation's one mise (src/features/tools/host.ts), without any
// config file, whose aliases and settings would make the answer depend on the machine.
import { Effect, FileSystem, Result, Schema } from "effect";
import type { ChildProcessSpawner } from "effect/process";

import { managedMisePath, miseExecutable } from "./mise-bootstrap.ts";
import { machineFolders } from "../machine/paths.ts";
import { type Office, OfficeError } from "../../office.ts";
import { runCommand } from "./process.ts";
import { decode, openDecodeOptions } from "../../parse.ts";
import { defaultPins } from "../../versions.ts";

/** Each registry short name and alias, with the backend it stands for. */
export type ToolRegistry = ReadonlyMap<string, string>;

const Registry = Schema.Array(Schema.Struct({ short: Schema.String, backends: Schema.Array(Schema.String), aliases: Schema.optionalKey(Schema.Array(Schema.String)) }));

/** The registry from `mise registry --json`'s output: short names first, then aliases no short name has. */
export function parseRegistry(json: string): ToolRegistry {
  const read = decode(Registry, JSON.parse(json), openDecodeOptions);

  if (Result.isFailure(read)) throw new Error(`mise registry --json: ${read.failure.join("; ")}`);
  const registry = new Map<string, string>();

  for (const { short, backends } of read.success) {
    if (backends[0] !== undefined) registry.set(short, backends[0]);
  }

  for (const { aliases = [], backends } of read.success) {
    for (const alias of aliases) {
      if (backends[0] !== undefined && !registry.has(alias)) registry.set(alias, backends[0]);
    }
  }

  return registry;
}

/** The backend-qualified tool `name` stands for, or undefined for a short name the registry lacks. */
export function canonicalTool(registry: ToolRegistry, name: string): string | undefined {
  return name.includes(":") ? name : registry.get(name);
}

/** Reads a registry when it is run; admission runs it only when a short name must be resolved. */
export type RegistryRead = Effect.Effect<ToolRegistry, OfficeError, FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner>;

const read = new Map<string, ToolRegistry>();

const noConfig = { env: { MISE_NO_CONFIG: "1" }, extendEnv: true };

/** The registry of the mise at `mise`, an absolute path, read once per executable in this process. Fails when it can't answer. */
export const miseRegistry = Effect.fn("registry.miseRegistry")(function* (mise: string) {
  const known = read.get(mise);

  if (known !== undefined) return known;
  const ran = yield* runCommand([mise, "registry", "--json"], { cwd: "/", timeout: 60_000, ...noConfig });

  if (ran.status !== 0) return yield* new OfficeError({ message: `${mise} registry --json failed: ${ran.stderr.trim() || `exit status ${ran.status}`}` });
  const registry = yield* Effect.try({ try: () => parseRegistry(ran.stdout), catch: error => new OfficeError({ message: error instanceof Error ? error.message : String(error) }) });

  read.set(mise, registry);

  return registry;
});

/** The mise an operation on the shared tools runs, by its real absolute path, and the version that file reports. */
export type AttestedMise = { path: string; version: string };

/** The version the mise at `path` reports, or undefined when it reports none. */
const reportedVersion = Effect.fnUntraced(function* (path: string) {
  const ran = yield* runCommand([path, "--version"], { timeout: 30_000, ...noConfig });

  return ran.status === 0 ? /^(\d+\.\d+\.\d+(?:-[\w.-]+)?)/.exec(ran.stdout)?.[1] : undefined;
});

/** The mise version an office pins: office.yaml's `tools.mise`, else the release's default. */
function misePin(office: Pick<Office, "tools">): string {
  return office.tools.runtimes.mise.version ?? defaultPins.mise.version;
}

/**
 * The one mise every step of an operation on the shared tools runs (registry, planning and
 * staging): the office's private copy when installed, else the copy on PATH outside its wrappers
 * and mise's shims. Use its real absolute path and require it to report exactly `pin`.
 */
const toolsMise = Effect.fnUntraced(function* (pin: string) {
  const fs = yield* FileSystem.FileSystem;
  const executable = yield* miseExecutable();
  const path = executable === undefined ? undefined : yield* fs.realPath(executable).pipe(Effect.mapError(error => new OfficeError({ message: error.message })));
  const version = path === undefined ? undefined : yield* reportedVersion(path);

  if (path !== undefined && version === pin) return { path, version } satisfies AttestedMise;
  const found = path === undefined ? "there is no mise on PATH or in office's host tools" : `${path} reports ${version ?? "no version"}`;

  const remedy = executable === managedMisePath(yield* machineFolders) ? `install mise ${pin} in the office's host-tools, or pin its installed version` : `install mise ${pin} on the host PATH, or pin the version you run`;

  return yield* new OfficeError({ message: `the shared tools run only mise ${pin}, the version this office pins (office.yaml tools.mise), but ${found}; office doesn't install, replace or repin your mise for them: ${remedy} in office.yaml and run office pin` });
});

/** The mise the shared tools of `office` run: its pin (`toolsMise`). */
export const officeMise = Effect.fn("registry.officeMise")(function* (office: Pick<Office, "tools">) {
  return yield* toolsMise(misePin(office));
});

/** The registry of the mise the shared tools of `office` run (`officeMise`). */
export const officeRegistry = Effect.fn("registry.officeRegistry")(function* (office: Pick<Office, "tools">) {
  return yield* miseRegistry((yield* officeMise(office)).path);
});
