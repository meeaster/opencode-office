// What Mise's operations take and answer, and the failures they name (mise.ts is the service).
// A module of its own so the live implementation (live.ts), which the service loads, needs
// nothing of the service's.
import { Schema } from "effect";
import type { Effect, FileSystem, Path } from "effect";
import type { ChildProcessSpawner } from "effect/process";

import type { OfficeError } from "../../../office.ts";
import { displayLines } from "../../../report/reporter.ts";

/** Environment variables, by name. */
export type Variables = Readonly<Record<string, string>>;

/** How to start mise: the command before mise's own arguments, `[mise]` or `[sfw, mise]`, and the variables that command needs over the caller's. */
export type Program = { readonly argv: ReadonlyArray<string>; readonly env?: Variables };

/**
 * An isolated run of mise: run in `dir`, every mise folder inside `root`, no MISE_ variable of the
 * caller's, only `trusted` trusted, discovery stopping at `ceiling` (default `root`). `runtimes`
 * come first on PATH, after `path`; the caller's mise shims leave it. `data` is an install's own
 * data folder, and mise then never asks; `variables` are for the programs mise starts, such as
 * package managers' settings.
 */
export type Isolation = {
  readonly root: string;
  readonly dir: string;
  readonly trusted: string;
  readonly runtimes?: ReadonlyArray<string>;
  readonly ceiling?: string;
  readonly data?: string;
  readonly path?: ReadonlyArray<string>;
  readonly variables?: Variables;
};

/** Each registry short name and alias, with the backend it stands for. */
export type ToolRegistry = ReadonlyMap<string, string>;

/**
 * A tool a plan asks for at `latest`, with its own release age where it differs from the plan's,
 * and `prerelease` when mise may select a prerelease of it, which it otherwise leaves out.
 */
export type PlannedTool = { readonly name: string; readonly age?: string; readonly prerelease?: boolean };

/** `mise outdated`'s answer for one requested tool. */
export type OutdatedRow = { readonly requested: string; readonly current: string | null; readonly latest: string };

/** A bootstrap resource and what applying would do to it. */
export type BootstrapResource = { readonly kind: string; readonly name: string; readonly action: string; readonly current?: string | null | undefined };

/** mise ran and exited unsuccessfully (status 1 also when it didn't start or ran past its time); what it printed. */
export class MiseFailed extends Schema.TaggedError<MiseFailed>()("MiseFailed", { status: Schema.Number, stdout: Schema.String, stderr: Schema.String }) {}

/** mise succeeded, but its output isn't what office reads: not JSON (`json` false), or not of the shape office reads; with what it printed on stderr. */
export class MiseUnreadable extends Schema.TaggedError<MiseUnreadable>()("MiseUnreadable", { json: Schema.Boolean, issues: Schema.Array(Schema.String), stderr: Schema.String }) {}

/** mise's warnings in `stderr`, such as a release its age left out or a backend without dates. */
export function miseWarnings(stderr: string): Array<string> {
  return stderr.split("\n").map(line => line.trim()).filter(line => /^mise\s+WARN\b/.test(line));
}

/** The first error line of a failure, without mise's prefix; else its standard error, else its status. mise ends every failure with a hint to rerun verbosely. */
export function firstError({ status, stderr }: MiseFailed): string {
  const errors = stderr.split("\n").filter(line => line.includes("ERROR") && !line.includes("MISE_VERBOSE"));

  return errors[0]?.replace(/^.*?ERROR\s*/, "") ?? (stderr.trim() || `exit ${status}`);
}

/** The last few lines of a failure that say what went wrong, such as a build's errors before mise's own, without blank lines, terminal escapes or mise's version and verbosity notes. */
export function lastLines({ status, stdout, stderr }: MiseFailed): string {
  const lines = displayLines(stderr.trim() ? stderr : stdout).map(line => line.trim()).filter(line => !/^mise ERROR (Version:|Run with --verbose)|^hint:/.test(line));

  return lines.length > 0 ? lines.slice(-3).join(" | ") : `exit ${status}`;
}

export interface MiseOperations {
  /** The mise office runs on this host: its private copy in host-tools, else a native mise in a usual folder or on PATH, else a script that reports a version. */
  readonly executable: Effect.Effect<string | undefined>;
  /** The version the mise at `path` reports, read without config; undefined when it reports none. */
  readonly version: (path: string) => Effect.Effect<string | undefined>;
  /** The registry of the mise at `mise`, read offline without config, once per executable. */
  readonly registry: (mise: string) => Effect.Effect<ToolRegistry, OfficeError>;
  /** The absolute path mise resolves `command` to in `dir`, under the caller's config, installing nothing; undefined otherwise. */
  readonly resolve: (mise: string, dir: string, command: string) => Effect.Effect<string | undefined>;
  /** The sysroot of the Rust toolchain mise gives `dir` under the caller's config (`rustc --print sysroot` through `mise exec`), installing nothing; undefined when there is none. */
  readonly sysroot: (mise: string, dir: string) => Effect.Effect<string | undefined>;

  /** The versions of `tool` mise has installed, whichever config selects them or none; undefined when it can't say. */
  readonly installed: (mise: string, tool: string) => Effect.Effect<ReadonlyArray<string> | undefined>;
  /** Where mise installed `command` of `tool` at `version`, read without config; undefined when it isn't installed. */
  readonly installedExecutable: (mise: string, tool: string, version: string, command: string) => Effect.Effect<string | undefined>;
  /** Installs exact `specs` (`tool@version`) without config, from `/`, its output to the running stage. */
  readonly installHost: (program: Program, specs: ReadonlyArray<string>) => Effect.Effect<void, MiseFailed>;

  /** Trusts the config file `config`, its output to the running stage. */
  readonly trust: (mise: string, config: string) => Effect.Effect<void, MiseFailed>;
  /** Installs what the config in `dir` selects, its output to the running stage. */
  readonly installConfig: (program: Program, dir: string) => Effect.Effect<void, MiseFailed>;
  /** The newer release of each of `pins` (`tool@version`, as the config in `dir` requests them), at least `age` old; `unchecked` are the lines naming a tool mise couldn't check. */
  readonly outdated: (mise: string, dir: string, pins: ReadonlyArray<string>, age: string) => Effect.Effect<{ readonly rows: Readonly<Record<string, OutdatedRow>>; readonly unchecked: ReadonlyArray<string> }, MiseFailed | MiseUnreadable>;
  /** The newest release `spec` stands for in `dir`, with `age` at least that old: a tool, or `tool@version` to tell an exact pin from a range. */
  readonly latest: (mise: string, dir: string, spec: string, age?: string) => Effect.Effect<string, MiseFailed>;
  /** Installs exact `specs` with the config in `dir`, never asking. */
  readonly install: (program: Program, dir: string, specs: ReadonlyArray<string>) => Effect.Effect<void, MiseFailed>;
  /** Rewrites the mise.lock in `dir` for its mise.toml. */
  readonly lock: (mise: string, dir: string) => Effect.Effect<void, MiseFailed>;

  /** Whether mise lists `version` among `tool`'s releases, at no age limit, as exact requests aren't age-filtered. */
  readonly listsRelease: (program: Program, isolation: Isolation, tool: string, version: string) => Effect.Effect<{ readonly listed: boolean; readonly warnings: ReadonlyArray<string> }, MiseFailed>;
  /** The exact release a dry run of `mise upgrade --bump` selects for each of `tools` at `age` (or its own), by the name mise prints. */
  readonly plan: (program: Program, isolation: Isolation, age: string, tools: ReadonlyArray<PlannedTool>) => Effect.Effect<{ readonly installs: ReadonlyMap<string, string>; readonly warnings: ReadonlyArray<string> }, MiseFailed | MiseUnreadable>;
  /** Installs `tool` at exactly `version`, its only config. */
  readonly installExact: (program: Program, isolation: Isolation, tool: string, version: string) => Effect.Effect<void, MiseFailed>;
  /** Where mise installed `spec` (`tool@version`). */
  readonly where: (program: Program, isolation: Isolation, spec: string) => Effect.Effect<string, MiseFailed>;
  /** Where executable `name` of `spec` (`tool@version`) is. */
  readonly toolExecutable: (program: Program, isolation: Isolation, spec: string, name: string) => Effect.Effect<string, MiseFailed>;
  /** The file mise reads `task` from, as it says; undefined when it doesn't say. */
  readonly taskSource: (program: Program, isolation: Isolation, task: string) => Effect.Effect<string | undefined, MiseFailed>;
  /** Runs `task`. */
  readonly runTask: (program: Program, isolation: Isolation, task: string) => Effect.Effect<void, MiseFailed>;

  /** What `mise bootstrap` would change, with mise reading only `files` (machine-wide mise files, in conf.d's order), without sudo, network or changes. */
  readonly bootstrapPlan: (mise: string, files: ReadonlyArray<string>) => Effect.Effect<{ readonly resources: ReadonlyArray<BootstrapResource>; readonly unchanged: number }, MiseFailed | MiseUnreadable>;
  /** Applies the packages and files `files` declare, mise given this terminal for sudo's prompt. */
  readonly bootstrap: (mise: string, files: ReadonlyArray<string>) => Effect.Effect<void, MiseFailed>;
}

/** The services the live operations run on, captured when the layer is built. */
export type MiseServices = ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path;
