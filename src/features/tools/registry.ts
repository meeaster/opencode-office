// Which tool a name stands for, from mise's own registry: a short name or an alias stands for the
// first backend the registry lists for it, the one mise prefers; a backend-qualified name stands
// for itself. Read offline from the operation's one mise (src/features/tools/host.ts), without any
// config file, whose aliases and settings would make the answer depend on the machine.
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { Schema } from "effect";

import { managedMisePath, miseExecutable } from "./mise-bootstrap.ts";
import type { Office } from "../../office.ts";
import { decode, openDecodeOptions } from "../../parse.ts";
import { defaultPins } from "../../versions.ts";

/** Each registry short name and alias, with the backend it stands for. */
export type ToolRegistry = ReadonlyMap<string, string>;

const Registry = Schema.Array(Schema.Struct({ short: Schema.String, backends: Schema.Array(Schema.String), aliases: Schema.optionalKey(Schema.Array(Schema.String)) }));

/** The registry from `mise registry --json`'s output: short names first, then aliases no short name has. */
export function parseRegistry(json: string): ToolRegistry {
  const read = decode(Registry, JSON.parse(json), openDecodeOptions);

  if (!read.ok) throw new Error(`mise registry --json: ${read.errors.join("; ")}`);
  const registry = new Map<string, string>();

  for (const { short, backends } of read.value) {
    if (backends[0] !== undefined) registry.set(short, backends[0]);
  }

  for (const { aliases = [], backends } of read.value) {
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

const read = new Map<string, ToolRegistry>();

/** The registry of the mise at `mise`, an absolute path, read once per executable in this process. Throws when it can't answer. */
export function miseRegistry(mise: string): ToolRegistry {
  const known = read.get(mise);

  if (known !== undefined) return known;
  const registry = parseRegistry(execFileSync(mise, ["registry", "--json"], { cwd: "/", encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, MISE_NO_CONFIG: "1" } }));

  read.set(mise, registry);

  return registry;
}

/** The mise an operation on the shared tools runs, by its real absolute path, and the version that file reports. */
export type AttestedMise = { path: string; version: string };

/** The version the mise at `path` reports, or undefined when it reports none. */
function reportedVersion(path: string): string | undefined {
  try {
    return /^(\d+\.\d+\.\d+(?:-[\w.-]+)?)/.exec(execFileSync(path, ["--version"], { encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, MISE_NO_CONFIG: "1" } }))?.[1];
  } catch {
    return undefined;
  }
}

/** The mise version an office pins: office.yaml's `tools.mise`, else the release's default. */
function misePin(office: Pick<Office, "tools">): string {
  return office.tools.runtimes.mise.version ?? defaultPins.mise.version;
}

/**
 * The one mise every step of an operation on the shared tools runs (registry, planning and
 * staging): the office's private copy when installed, else the copy on PATH outside its wrappers
 * and mise's shims. Use its real absolute path and require it to report exactly `pin`.
 */
function toolsMise(pin: string): AttestedMise {
  const executable = miseExecutable();
  const path = executable === undefined ? undefined : realpathSync(executable);
  const version = path === undefined ? undefined : reportedVersion(path);

  if (path !== undefined && version === pin) return { path, version };
  const found = path === undefined ? "there is no mise on PATH or in office's host tools" : `${path} reports ${version ?? "no version"}`;

  const remedy = executable === managedMisePath() ? `install mise ${pin} in the office's host-tools, or pin its installed version` : `install mise ${pin} on the host PATH, or pin the version you run`;

  throw new Error(`the shared tools run only mise ${pin}, the version this office pins (office.yaml tools.mise), but ${found}; office doesn't install, replace or repin your mise for them: ${remedy} in office.yaml and run office pin`);
}

/** The mise the shared tools of `office` run: its pin (`toolsMise`). */
export function officeMise(office: Pick<Office, "tools">): AttestedMise {
  return toolsMise(misePin(office));
}

/** The registry of the mise the shared tools of `office` run (`officeMise`). */
export function officeRegistry(office: Pick<Office, "tools">): ToolRegistry {
  return miseRegistry(officeMise(office).path);
}
