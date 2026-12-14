// Staging one exact release of a shared tool beside whatever is active, without activating it
// (src/features/tools/applied.ts does that).
//
// - A mise-managed tool installs fresh into a new mise data folder of its own in the office's tool
//   state, never into one an earlier install or another tool used, from an isolated folder: its
//   mise.toml names the exact version, no config of the caller's, the office's or the machine's is
//   read, its downloads and package store are in a throwaway folder, and mise runs behind the
//   office's Socket Firewall (src/features/tools/host.ts). mise verifies the artifact as its backend does; office adds no check
//   of its own and turns none of mise's off, and any failure of mise's, a missing prerequisite
//   included, fails the stage with mise's own words. An npm tool installs with pnpm, whose
//   transitive releases wait the tool's age. A cargo tool builds with the office's own Rust, and
//   without it fails before mise runs, saying to add it. Every path mise names must be inside that data folder.
// - A provided tool runs its package's own mise task, behind Socket Firewall, in the package's real
//   folder, which is the only config mise reads, with the applied tools first on PATH and the
//   version and an empty staging folder in its environment. mise must find the task in a file of
//   that folder, or it doesn't run. Each executable it leaves must be a regular file with the
//   SHA-256 the provider's release list states for that version; only then does the folder become
//   that version's. A version's folder that is there already is used only when it still matches;
//   anything else there, or a link anywhere on the way, is refused, never replaced.
//
// Either way the staged executables' paths and SHA-256 are what activation records: what office
// identifies them by, and later sees drift against, not proof of who published them.
import { dirname, join, relative, sep } from "node:path";
import { Effect, FileSystem, Result } from "effect";

import type { Release } from "../../../packages/tools/handles.ts";
import { OfficeError } from "../../office.ts";
import { releaseAgeVariables } from "./sfw.ts";
import { ownedFolder, projectionPath, toolsState } from "./applied.ts";
import type { AppliedExecutable } from "./applied.ts";
import { fileSha256 } from "./download.ts";
import { lastLines, Mise } from "./mise/mise.ts";
import type { Isolation, MiseFailed } from "./mise/mise.ts";
import type { SelectionInputs } from "./selection.ts";

/** A staged release: its identity (each executable's SHA-256 as staged), and each executable's path and SHA-256. */
export type Staged = { version: string; identity: string; bin: Record<string, AppliedExecutable> };

/** What staging needs: mise (behind sfw) and the runtimes' folders. */
export type StagingInputs = Pick<SelectionInputs, "mise" | "runtimes">;

const failure = (message: string) => new OfficeError({ message });

const sha256 = (path: string) => fileSha256(path).pipe(Effect.map(hex => `sha256:${hex}`));

/** Whether `path` is a file with an execute bit set. */
const executable = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  const info = yield* fs.stat(path).pipe(Effect.orElseSucceed(() => undefined));

  return info !== undefined && (info.mode & 0o111) !== 0;
});

/** What `path` is without following a link, or undefined when nothing is there. */
const lstatIfAny = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;

  return yield* fs.lstat(path).pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)));
});

/** Whether something is at `path`; a path through a file is nothing. */
const present = (path: string) => FileSystem.FileSystem.use(fs => fs.exists(path)).pipe(Effect.orElseSucceed(() => false));

const owned = ownedFolder;

/** `operation`, failing with `what` and mise's own words when mise fails. */
const attempt = <A, R>(operation: Effect.Effect<A, MiseFailed, R>, what: string) => operation.pipe(
  Effect.catchTag("MiseFailed", error => Effect.fail(failure(`${what} failed (exit ${error.status}): ${lastLines(error)}`))),
);

/** A tool's own folder name: one per backend-qualified name, and never the same for two (`a/b` and `a-b` included), or a path. */
function toolFolder(tool: string): string {
  return encodeURIComponent(tool).replaceAll(".", "%2E");
}

/** A version as a folder name; a failure for one that would be a path. */
function versionFolder(tool: string, version: string): Result.Result<string, OfficeError> {
  if (version === "" || version.includes("/") || version.includes("\\") || /^\.+$/.test(version)) {
    return Result.fail(failure(`tool ${tool}'s version ${JSON.stringify(version)} can't name a folder`));
  }

  return Result.succeed(version);
}

/** Whether `path` is `folder` or inside it, both real paths. */
function inside(folder: string, path: string): boolean {
  const way = relative(folder, path);

  return way === "" || (way !== ".." && !way.startsWith(`..${sep}`) && !way.startsWith(sep));
}

/** The identity of staged executables: each one's name and SHA-256. */
function identityOf(bin: Readonly<Record<string, AppliedExecutable>>): string {
  return Object.entries(bin).map(([name, { sha256: digest }]) => `${name} ${digest}`).join(", ");
}

/** A mise-managed tool to stage: its backend-qualified name, exact version, its executables and its consumers' age. */
export type ManagedRelease = { tool: string; version: string; bin: ReadonlyArray<string>; age: string };

/**
 * Installs `release` fresh with mise into a new data folder of its own in the office's tool state,
 * every executable inside that folder. Fails naming the tool and mise's error, removing the folder.
 */
export const stageManaged = Effect.fn("staging.stageManaged")(function* (office: { state: string }, release: ManagedRelease, { mise, runtimes = [] }: StagingInputs) {
  const fs = yield* FileSystem.FileSystem;
  const service = yield* Mise;
  const spec = `${release.tool}@${release.version}`;

  if (release.tool.startsWith("cargo:") && !runtimes.some(folder => Bun.which("cargo", { PATH: folder }) !== null)) {
    return yield* failure(`tool ${spec} builds with cargo, and this office has no Rust installed: add a line rust = "<version>" to machine.mise.toml, install it with mise install rust, then run office up`);
  }
  const version = yield* Effect.fromResult(versionFolder(release.tool, release.version));
  const parent = yield* owned(join(yield* owned(join(yield* owned(toolsState(office)), "managed")), toolFolder(release.tool)));
  const data = yield* fs.makeTempDirectory({ directory: parent, prefix: `${version}-` });

  return yield* Effect.scoped(Effect.gen(function* () {
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "office-tool-stage-" });
    const stage = join(root, "stage");

    yield* fs.makeDirectory(stage);
    // An npm tool installs with pnpm, which waits the tool's age for every dependency.
    const npm = Object.fromEntries(release.tool.startsWith("npm:") ? [["MISE_NPM_PACKAGE_MANAGER", "pnpm"]] : []);
    // Nothing an earlier install downloaded, stored or built is reused: pnpm's store, npm's cache,
    // cargo's home (its registry, crates and config) and its build folder are this run's.
    const fresh = { pnpm_config_store_dir: join(root, "pnpm-store"), npm_config_cache: join(root, "npm-cache"), CARGO_HOME: join(root, "cargo-home"), CARGO_TARGET_DIR: join(root, "cargo-target") };
    const isolation: Isolation = { root, dir: stage, trusted: stage, runtimes, data, variables: { ...Object.fromEntries(releaseAgeVariables(release.age)), ...fresh, ...npm } };
    const real = yield* fs.realPath(data);

    const contained = Effect.fnUntraced(function* (path: string, what: string) {
      if (!(yield* present(path)) || !inside(real, yield* fs.realPath(path))) {
        return yield* failure(`tool ${spec}: mise names ${path} for ${what}, which isn't inside its fresh install in ${data}`);
      }

      return path;
    });

    yield* attempt(service.installExact(mise, isolation, release.tool, release.version), `installing tool ${spec}`);
    yield* contained(yield* attempt(service.where(mise, isolation, spec), `finding tool ${spec}`), "its install");

    const bin: Record<string, AppliedExecutable> = {};

    for (const name of release.bin) {
      const path = yield* contained(yield* attempt(service.toolExecutable(mise, isolation, spec, name), `finding executable ${name} of tool ${spec}`), `executable ${name}`);

      if (!(yield* executable(path))) {
        return yield* failure(`tool ${spec} has no executable ${name} at ${path}`);
      }
      bin[name] = { path, sha256: yield* sha256(path) };
    }

    return { version: release.version, identity: identityOf(bin), bin } satisfies Staged;
  })).pipe(Effect.onError(() => fs.remove(data, { recursive: true, force: true }).pipe(Effect.ignore)));
}, Effect.catchTag("PlatformError", error => Effect.fail(failure(error.message))));

/** The real path of the file mise read a task from, as mise says; undefined when it doesn't say, or names no file. */
const taskSource = Effect.fnUntraced(function* (source: string | undefined) {
  const fs = yield* FileSystem.FileSystem;

  return source !== undefined && (yield* present(source)) ? yield* fs.realPath(source) : undefined;
});

/** A provided tool to stage: its name, exact version, executables, the package folder whose task stages it, the task, and the provider's releases. */
export type ProvidedRelease = { tool: string; version: string; bin: ReadonlyArray<string>; folder: string; task: string; releases: ReadonlyArray<Pick<Release, "version" | "digests">> };

/** Where a provided tool's version is kept once staged. */
function providedFolder(office: { state: string }, tool: string, version: string): Result.Result<string, OfficeError> {
  return Result.map(versionFolder(tool, version), folder => join(toolsState(office), "provided", toolFolder(tool), folder));
}

/** Each executable in `folder` against the release's digest; the first that doesn't match, or undefined. */
const mismatch = Effect.fnUntraced(function* (folder: string, release: Pick<Release, "digests">, bin: ReadonlyArray<string>) {
  for (const name of bin) {
    const path = join(folder, name);
    const wanted = release.digests[name];

    if (wanted === undefined) {
      return `the release list states no digest for executable ${name}`;
    }

    if ((yield* lstatIfAny(path))?.type !== "File" || !(yield* executable(path))) {
      return `it left no executable ${name}, as a regular file`;
    }
    const actual = yield* sha256(path);

    if (actual !== wanted) {
      return `executable ${name} is ${actual}, not the ${wanted} its release list states`;
    }
  }

  return undefined;
});

/**
 * Why `release` can't be staged into its version's folder, or undefined: a link or other file on
 * the way there, or a folder there already that isn't that release's staged output. Office
 * neither follows nor replaces either.
 */
export const providedDestination = Effect.fn("staging.providedDestination")(function* (office: { state: string }, release: Pick<ProvidedRelease, "tool" | "version" | "bin" | "releases">) {
  const spec = `${release.tool}@${release.version}`;
  const target = yield* Effect.fromResult(providedFolder(office, release.tool, release.version));
  const tools = toolsState(office);
  const listed = release.releases.find(item => item.version === release.version);

  for (let path = target; inside(tools, path); path = dirname(path)) {
    const info = yield* lstatIfAny(path);

    if (info !== undefined && info.type !== "Directory") {
      return `tool ${spec}: ${path} is a link or not a folder, so office doesn't stage there; move it aside`;
    }

    if (path === tools) {
      break;
    }
  }

  if ((yield* present(target)) && (listed === undefined || (yield* mismatch(target, listed, release.bin)) !== undefined)) {
    return `tool ${spec}: ${target} is there already and isn't this release's staged output, so office doesn't replace it; move it aside`;
  }

  return undefined;
}, Effect.catchTag("PlatformError", error => Effect.fail(failure(error.message))));

/**
 * Stages `release` with its package's own mise task into an empty folder, which becomes the
 * version's folder once every executable matches the release list. A version already staged and
 * still matching is used as it is; any other occupant is refused (`providedDestination`). Fails
 * naming the tool.
 */
export const stageProvided = Effect.fn("staging.stageProvided")(function* (office: { state: string }, release: ProvidedRelease, { mise, runtimes = [] }: StagingInputs) {
  const fs = yield* FileSystem.FileSystem;
  const spec = `${release.tool}@${release.version}`;
  const listed = release.releases.find(item => item.version === release.version);

  if (listed === undefined) {
    return yield* failure(`tool ${spec} isn't among the releases its provider lists`);
  }
  const refusal = yield* providedDestination(office, release);

  if (refusal !== undefined) {
    return yield* failure(refusal);
  }
  const target = yield* Effect.fromResult(providedFolder(office, release.tool, release.version));

  const staged = Effect.fnUntraced(function* (folder: string) {
    const bin: Record<string, AppliedExecutable> = {};

    for (const name of release.bin) {
      bin[name] = { path: join(folder, name), sha256: yield* sha256(join(folder, name)) };
    }

    return { version: release.version, identity: release.bin.map(name => `${name} ${listed.digests[name]}`).join(", "), bin } satisfies Staged;
  });

  if (yield* present(target)) {
    return yield* staged(target);
  }
  const parent = yield* owned(join(yield* owned(join(yield* owned(toolsState(office)), "provided")), toolFolder(release.tool)));
  const output = yield* fs.makeTempDirectory({ directory: parent, prefix: `.stage-${release.version}-` });

  return yield* Effect.scoped(Effect.gen(function* () {
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "office-tool-task-" });
    const source = yield* fs.realPath(release.folder);
    // Only the package's own folder is config: discovery stops above it, and nothing else is trusted.
    // The applied shared tools come first on PATH, so a task finds the office's bun.
    const isolation: Isolation = { root, dir: source, trusted: source, runtimes, ceiling: dirname(source), path: [projectionPath(office)], variables: { OFFICE_TOOL_NAME: release.tool, OFFICE_TOOL_VERSION: release.version, OFFICE_STAGE_DIR: output } };
    const service = yield* Mise;
    const owner = yield* taskSource(yield* attempt(service.taskSource(mise, isolation, release.task), `finding task ${release.task} of tool ${spec}'s package`));

    if (owner === undefined || !owner.startsWith(`${source}/`)) {
      return yield* failure(`tool ${spec}: task ${release.task} isn't its package's own (mise finds it in ${owner ?? "no file"}, not under ${source})`);
    }

    yield* attempt(service.runTask(mise, isolation, release.task), `staging tool ${spec} with its package's task ${release.task}`);
    const wrong = yield* mismatch(output, listed, release.bin);

    if (wrong !== undefined) {
      return yield* failure(`tool ${spec} didn't stage: ${wrong}`);
    }
    yield* fs.rename(output, target);

    return yield* staged(target);
  })).pipe(Effect.ensuring(fs.remove(output, { recursive: true, force: true }).pipe(Effect.ignore)));
}, Effect.catchTag("PlatformError", error => Effect.fail(failure(error.message))));
