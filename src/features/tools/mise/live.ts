// Mise's live implementation (mise.ts): each operation's command line, environment and the reading
// of what mise prints. JSON where mise offers it (registry, installs, outdated, task info,
// bootstrap plan); text where it doesn't: `ls-remote` lists versions one per line, `upgrade
// --dry-run` prints `Would install <tool>@<exact>`, and `which`, `where` and `latest` print a path
// or a version.
import { accessSync, constants } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";

import { Cache, Effect, FileSystem, Option, Result, Schema } from "effect";
import type { Context, PlatformError } from "effect";
import { ChildProcess } from "effect/process";

import { path as pathVariable } from "../../../lib/env.ts";
import { OfficeError } from "../../../office.ts";
import { decode, openDecodeOptions, parseJson } from "../../../parse.ts";
import { stream } from "../../../report/index.ts";
import { machineFolders } from "../../machine/paths.ts";
import { managedMisePath } from "../tools-root.ts";
import { MiseFailed, MiseUnreadable, miseWarnings } from "./data.ts";
import type { Isolation, MiseOperations, MiseServices, PlannedTool, Program, ToolRegistry, Variables } from "./data.ts";
import { runCommand } from "../process.ts";
import type { Ran } from "../process.ts";
import { hostWrappers } from "../sfw.ts";

type Environment = Readonly<Record<string, string | undefined>>;

/** mise without any config, answering yes and never updating itself. */
const noConfig = { MISE_NO_CONFIG: "1", MISE_YES: "1", MISE_NO_AUTO_UPDATE: "1" };

const failed = ({ status, stdout, stderr }: Ran) => new MiseFailed({ status, stdout, stderr });

/** `ran`'s output, or its failure. */
const succeeded = (ran: Ran) => ran.status === 0 ? Effect.succeed(ran) : Effect.fail(failed(ran));

/** What `text` decodes to as JSON of `schema`, or why it doesn't. */
function readJson<S extends Schema.ConstraintDecoder<unknown>>(schema: S, text: string, stderr = ""): Result.Result<S["Type"], MiseUnreadable> {
  const parsed = parseJson(text);

  if (Result.isFailure(parsed)) {
    return Result.fail(new MiseUnreadable({ json: false, issues: [parsed.failure], stderr }));
  }
  const read = decode(schema, parsed.success, openDecodeOptions);

  return Result.isFailure(read) ? Result.fail(new MiseUnreadable({ json: true, issues: read.failure, stderr })) : Result.succeed(read.success);
}

const Registry = Schema.Array(Schema.Struct({ short: Schema.String, backends: Schema.Array(Schema.String), aliases: Schema.optionalKey(Schema.Array(Schema.String)) }));

/** The registry from `mise registry --json`'s output: short names first, then aliases no short name has. */
export function parseRegistry(json: string): Result.Result<ToolRegistry, string> {
  const read = readJson(Registry, json);

  if (Result.isFailure(read)) {
    return Result.fail(read.failure.json ? `mise registry --json: ${read.failure.issues.join("; ")}` : read.failure.issues.join("; "));
  }
  const registry = new Map<string, string>();

  for (const { short, backends } of read.success) {
    if (backends[0] !== undefined) {
      registry.set(short, backends[0]);
    }
  }

  for (const { aliases = [], backends } of read.success) {
    for (const alias of aliases) {
      if (backends[0] !== undefined && !registry.has(alias)) {
        registry.set(alias, backends[0]);
      }
    }
  }

  return Result.succeed(registry);
}

const Installs = Schema.Array(Schema.Struct({ version: Schema.String, installed: Schema.optionalKey(Schema.Boolean) }));

const Outdated = Schema.Record(Schema.String, Schema.Struct({ requested: Schema.String, current: Schema.NullOr(Schema.String), latest: Schema.String }));

const TaskInfo = Schema.Struct({ source: Schema.String });

const BootstrapPlan = Schema.Struct({
  resources: Schema.Array(Schema.Struct({ id: Schema.Struct({ kind: Schema.String, name: Schema.String }), action: Schema.String, current: Schema.optionalKey(Schema.NullOr(Schema.String)) })),
  summary: Schema.Struct({ unchanged: Schema.Number.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))) }),
});

/** The exact release of each tool a dry run would install, by the name the planning file gives it; a tool named twice is unreadable. */
function plannedInstalls({ stdout, stderr }: Ran): Result.Result<Map<string, string>, MiseUnreadable> {
  const selected = new Map<string, string>();

  for (const line of stdout.split("\n")) {
    const match = /^Would install (\S+)@([^@\s]+)$/.exec(line.trim());

    if (match === null) {
      continue;
    }

    if (selected.has(match[1])) {
      return Result.fail(new MiseUnreadable({ json: true, issues: [`mise planned ${match[1]} twice`], stderr }));
    }
    selected.set(match[1], match[2]);
  }

  return Result.succeed(selected);
}

/** The planning mise.toml: `age` for every tool, then each tool at `latest`, with its prereleases and its own age where it has them. */
export function planningToml(age: string, tools: ReadonlyArray<PlannedTool>): string {
  const lines = tools.map(tool => {
    const options = [...(tool.prerelease === true ? ["prerelease = true"] : []), ...(tool.age === undefined ? [] : [`minimum_release_age = ${JSON.stringify(tool.age)}`])];

    return `${JSON.stringify(tool.name)} = ${options.length === 0 ? '"latest"' : `{ version = "latest", ${options.join(", ")} }`}`;
  });

  return ["[settings]", `minimum_release_age = ${JSON.stringify(age)}`, "", "[tools]", ...lines, ""].join("\n");
}

/**
 * The environment of an isolated run: the caller's without any MISE_ variable, every mise folder
 * inside `root`, and only `trusted` trusted. The caller's mise shims leave PATH too: a shim
 * resolves its tool through the config this run hides. The `runtimes` folders come first instead,
 * so a program the run needs, such as npm tools' node and pnpm or cargo tools' Rust, is the one the host's toolchain
 * resolved before isolating; `path` goes before them.
 */
export function isolatedEnvironment(base: Environment, shims: string, { root, trusted, runtimes = [], ceiling = root, path = [], variables = {}, data }: Isolation): Variables {
  const env: Record<string, string> = {};

  for (const [key, value] of Object.entries(base)) {
    // __MISE_ too: an activated shell's __MISE_DIFF makes mise strip the PATH entries it thinks it
    // added, the runtimes' folders among them.
    if (value !== undefined && !key.startsWith("MISE_") && !key.startsWith("__MISE_")) {
      env[key] = value;
    }
  }

  const found = [...runtimes, ...(env.PATH ?? "").split(":").filter(dir => dir !== "" && dir !== shims && !runtimes.includes(dir))].join(":");

  const isolated = {
    ...env,
    PATH: [...path, found].filter(Boolean).join(":"),
    MISE_CONFIG_DIR: join(root, "config"),
    MISE_GLOBAL_CONFIG_FILE: join(root, "config/config.toml"),
    MISE_SYSTEM_CONFIG_DIR: join(root, "system"),
    MISE_DATA_DIR: join(root, "data"),
    MISE_STATE_DIR: join(root, "state"),
    MISE_CACHE_DIR: join(root, "cache"),
    MISE_CEILING_PATHS: ceiling,
    MISE_TRUSTED_CONFIG_PATHS: trusted,
    MISE_AUTO_INSTALL: "0",
    ...variables,
  };

  return data === undefined ? isolated : { ...isolated, MISE_DATA_DIR: data, MISE_YES: "1" };
}

/** Variables that would point mise at other config than the bootstrap scope's. */
const foreignConfig = new Set(["MISE_GLOBAL_CONFIG_FILE", "MISE_CONFIG_FILE", "MISE_ENV", "MISE_OVERRIDE_CONFIG_FILENAMES", "MISE_OVERRIDE_TOOL_VERSIONS_FILENAMES"]);

/** This process's environment now: tests change it between runs. */
const callerEnvironment = Effect.sync(() => ({ ...process.env }));

// FileSystem's access checks no execute permission.
const isExecutable = (path: string) => Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;

  yield* Effect.try(() => accessSync(path, constants.X_OK));

  return (yield* fs.stat(path)).type === "File";
}).pipe(Effect.orElseSucceed(() => false));

/** Whether `path` is a compiled program rather than a script: it doesn't start with `#!`. */
const isNative = (path: string) => Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const head = yield* Effect.scoped(Effect.flatMap(fs.open(path, { flag: "r" }), file => file.readAlloc(2)));

  return Option.isSome(head) && head.value.length === 2 && new TextDecoder("latin1").decode(head.value) !== "#!";
}).pipe(Effect.orElseSucceed(() => false));

/** The path a key of `fileIdentity`'s names, and what follows it. */
const pathOf = (key: string) => key.slice(0, key.indexOf("\0"));

const checked = <E>(effect: Effect.Effect<Ran, E>) => Effect.flatMap(effect, succeeded);

export const make = (services: Context.Context<MiseServices>): Effect.Effect<MiseOperations> => Effect.gen(function* () {
  const provided = Effect.provideContext(services);

  /** Runs `argv` to its end with its output kept: in `cwd`, with exactly `env`, or the caller's environment and `env` over it with `extendEnv`. */
  const ran = (argv: ReadonlyArray<string>, options: { cwd?: string; env?: Environment; extendEnv?: boolean; timeout?: number }) => provided(runCommand(argv, options));

  /** Runs `argv` with the caller's environment and `env` over it, its output to the running stage. */
  const streamed = (argv: ReadonlyArray<string>, options: { cwd?: string; env?: Environment; timeout?: number }) => Effect.gen(function* () {
    const base = yield* callerEnvironment;
    const [command = "", ...args] = argv;
    const result = yield* provided(stream(command, args, { cwd: options.cwd, timeout: options.timeout, env: { ...base, ...options.env } })).pipe(Effect.orDie);

    return yield* succeeded(result);
  });

  /**
   * `path` as the file it is now: its device, inode, size and modification time, or undefined when
   * it can't be read. A mise replaced in place (setup's install renames a new file over the old)
   * is another file, so an answer remembered for the old one is never given for it.
   */
  const fileIdentity = (path: string) => provided(FileSystem.FileSystem.use(fs => fs.stat(path))).pipe(
    Effect.map(info => `${path}\0${info.dev}:${Option.getOrElse(info.ino, () => "")}:${info.size}:${Option.getOrElse(Option.map(info.mtime, date => date.getTime()), () => "")}`),
    Effect.orElseSucceed(() => undefined),
  );

  /**
   * The answer `cache` gives for the file at `path`, looked up once per file this layer sees (one
   * command, one process), concurrent askers waiting for the one lookup. A file that can't be read
   * is asked every time.
   */
  const oncePerFile = <A, E>(cache: Cache.Cache<string, A, E>, path: string, read: (path: string) => Effect.Effect<A, E>, suffix = "") => Effect.flatMap(fileIdentity(path), key => key === undefined ? read(path) : Cache.get(cache, `${key}\0${suffix}`));

  const readVersion = (path: string) => ran([path, "--version"], { timeout: 30_000, env: { MISE_NO_CONFIG: "1" }, extendEnv: true }).pipe(
    Effect.map(result => result.status === 0 ? /^(\d+\.\d+\.\d+(?:-[\w.-]+)?)/.exec(result.stdout)?.[1] : undefined),
  );

  const versions = yield* Cache.make({ lookup: (key: string) => readVersion(pathOf(key)), capacity: 64 });

  const version = (path: string) => oncePerFile(versions, path, readVersion);

  /** Runs mise without config from `/`; what it printed, trimmed, or undefined when it failed. */
  const hostAnswer = (mise: string, args: ReadonlyArray<string>) => ran([mise, ...args], { cwd: "/", timeout: 600_000, env: noConfig, extendEnv: true }).pipe(
    Effect.map(result => result.status === 0 ? result.stdout.trim() : undefined),
  );

  /** Runs mise in `dir` with the caller's environment and `env` over it, never asking. */
  const inFolder = (program: Program, dir: string, args: ReadonlyArray<string>, env: Environment = {}) => ran([...program.argv, ...args], { cwd: dir, env: { ...program.env, ...env, MISE_YES: "1" }, extendEnv: true });

  /** Runs an isolated mise; succeeds with what it printed. */
  const isolated = (program: Program, isolation: Isolation, args: ReadonlyArray<string>, extra: Environment = {}) => Effect.gen(function* () {
    const { miseShims } = yield* machineFolders;
    const env = { ...isolatedEnvironment(yield* callerEnvironment, miseShims, isolation), ...program.env, ...extra };

    return yield* ran([...program.argv, ...args], { cwd: isolation.dir, env });
  });

  const platform = (effect: Effect.Effect<void, PlatformError.PlatformError, MiseServices>) => provided(effect).pipe(Effect.orDie);

  /**
   * Runs `body` with an environment in which mise reads only `files`, in the order mise's global
   * conf.d holds their links. The scratch folder goes when it returns.
   */
  const inScope = <A, E>(files: ReadonlyArray<string>, body: (env: Environment) => Effect.Effect<A, E>) => Effect.scoped(Effect.gen(function* () {
    const env = yield* provided(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "office-system-" });
      const conf = join(dir, "conf.d");

      yield* fs.makeDirectory(conf);
      yield* fs.makeDirectory(join(dir, "system"));

      for (const [index, file] of files.entries()) {
        yield* fs.symlink(file, join(conf, `${String(index).padStart(2, "0")}-${basename(file)}`));
      }
      const base = yield* callerEnvironment;

      return { ...Object.fromEntries(Object.entries(base).filter(([name]) => !foreignConfig.has(name))), MISE_CONFIG_DIR: dir, MISE_SYSTEM_CONFIG_DIR: join(dir, "system") };
    })).pipe(Effect.orDie);

    return yield* body(env);
  }));

  const readRegistry = (mise: string) => Effect.gen(function* () {
    const result = yield* ran([mise, "registry", "--json"], { cwd: "/", timeout: 60_000, env: { MISE_NO_CONFIG: "1" }, extendEnv: true });

    if (result.status !== 0) {
      return yield* new OfficeError({ message: `${mise} registry --json failed: ${result.stderr.trim() || `exit status ${result.status}`}` });
    }
    const registry = parseRegistry(result.stdout);

    if (Result.isFailure(registry)) {
      return yield* new OfficeError({ message: registry.failure });
    }

    return registry.success;
  });

  const registries = yield* Cache.make({ lookup: (key: string) => readRegistry(pathOf(key)), capacity: 64 });

  const readInstalled = (mise: string, tool: string) => Effect.gen(function* () {
    const text = yield* hostAnswer(mise, ["ls", "--installed", "--json", tool]);
    const read = text === undefined ? undefined : readJson(Installs, text);

    return read === undefined || Result.isFailure(read) ? undefined : read.success.filter(entry => entry.installed !== false).map(entry => entry.version);
  });

  // What the host has installed changes only when this layer installs, which forgets it all.
  const installs = yield* Cache.make({ lookup: (key: string) => readInstalled(pathOf(key), key.slice(key.lastIndexOf("\0") + 1)), capacity: 64 });
  const installing = <A, E>(effect: Effect.Effect<A, E>) => effect.pipe(Effect.ensuring(Cache.invalidateAll(installs)));

  return {
    executable: provided(Effect.gen(function* () {
      const folders = yield* machineFolders;
      const managed = managedMisePath(folders);

      if (yield* isExecutable(managed)) {
        return managed;
      }
      const skip = new Set([resolve(hostWrappers(folders)), folders.miseShims]);
      const pathDirs = (yield* pathVariable).split(":").filter(entry => isAbsolute(entry)).map(entry => resolve(entry)).sort();
      const dirs = new Set([join(folders.home, ".local/bin"), "/usr/local/bin", "/usr/bin", "/bin", ...pathDirs]);
      let script: string | undefined;

      for (const dir of dirs) {
        if (skip.has(dir)) {
          continue;
        }
        const path = join(dir, "mise");

        if (!(yield* isExecutable(path))) {
          continue;
        }

        if (yield* isNative(path)) {
          return path;
        }

        if (script === undefined && (yield* version(path)) !== undefined) {
          script = path;
        }
      }

      return script;
    })),

    version,

    registry: mise => oncePerFile(registries, mise, readRegistry),

    resolve: (mise, dir, command) => Effect.gen(function* () {
      const result = yield* ran([mise, "which", command], { cwd: dir, timeout: 60_000, env: { ...(yield* callerEnvironment), MISE_AUTO_INSTALL: "0" } });
      const path = result.stdout.trim();

      // mise doesn't resolve it here otherwise.
      return result.status === 0 && path.startsWith("/") ? path : undefined;
    }),

    sysroot: (mise, dir) => Effect.gen(function* () {
      // mise's rustc is rustup's proxy, which picks the toolchain mise selects; it must not install one either.
      const result = yield* ran([mise, "exec", "--", "rustc", "--print", "sysroot"], { cwd: dir, timeout: 60_000, env: { ...(yield* callerEnvironment), MISE_AUTO_INSTALL: "0", RUSTUP_AUTO_INSTALL: "0" } });
      const path = result.stdout.trim();

      return result.status === 0 && path.startsWith("/") ? path : undefined;
    }),

    installed: (mise, tool) => oncePerFile(installs, mise, path => readInstalled(path, tool), tool),

    installedExecutable: (mise, tool, version, command) => hostAnswer(mise, ["which", command, `--tool=${tool}@${version}`]),

    installHost: (program, specs) => installing(streamed([...program.argv, "install", ...specs], { cwd: "/", timeout: 600_000, env: { ...program.env, ...noConfig } }).pipe(Effect.asVoid)),

    trust: (mise, config) => streamed([mise, "trust", "--quiet", config], {}).pipe(Effect.asVoid),

    installConfig: (program, dir) => installing(streamed([...program.argv, "install", "--quiet"], { cwd: dir, env: program.env }).pipe(Effect.asVoid)),

    outdated: (mise, dir, pins, age) => Effect.gen(function* () {
      const result = yield* checked(inFolder({ argv: [mise] }, dir, ["outdated", "--bump", "--json", "--", ...pins], { MISE_MINIMUM_RELEASE_AGE: age }));
      const rows = yield* Effect.fromResult(readJson(Outdated, result.stdout.trim(), result.stderr));
      // mise can return successful JSON for the other tools when one backend failed.
      const unchecked = result.stderr.split("\n").filter(line => /could not check .* for updates/i.test(line)).map(line => line.trim());

      return { rows, unchecked };
    }),

    latest: (mise, dir, spec, age) => checked(inFolder({ argv: [mise] }, dir, ["latest", spec, ...(age === undefined ? [] : ["--minimum-release-age", age])])).pipe(Effect.map(result => result.stdout.trim())),

    install: (program, dir, specs) => installing(checked(inFolder(program, dir, ["install", ...specs])).pipe(Effect.asVoid)),

    lock: (mise, dir) => checked(inFolder({ argv: [mise] }, dir, ["lock"])).pipe(Effect.asVoid),

    listsRelease: (program, isolation, tool, version) => Effect.gen(function* () {
      const result = yield* isolated(program, isolation, ["ls-remote", tool, version], { MISE_MINIMUM_RELEASE_AGE: "0d" });

      if (result.status !== 0) {
        return yield* failed(result);
      }

      return { listed: result.stdout.split("\n").some(line => line.trim() === version), warnings: miseWarnings(result.stderr) };
    }),

    plan: (program, isolation, age, tools) => Effect.gen(function* () {
      yield* platform(FileSystem.FileSystem.use(fs => fs.writeFileString(join(isolation.dir, "mise.toml"), planningToml(age, tools))));
      const result = yield* checked(isolated(program, isolation, ["upgrade", "--bump", "--dry-run"]));

      return { installs: yield* Effect.fromResult(plannedInstalls(result)), warnings: miseWarnings(result.stderr) };
    }),

    installExact: (program, isolation, tool, version) => Effect.gen(function* () {
      yield* platform(FileSystem.FileSystem.use(fs => fs.writeFileString(join(isolation.dir, "mise.toml"), `[tools]\n${JSON.stringify(tool)} = ${JSON.stringify(version)}\n`)));
      yield* checked(isolated(program, isolation, ["install"]));
    }),

    where: (program, isolation, spec) => checked(isolated(program, isolation, ["where", spec])).pipe(Effect.map(result => result.stdout.trim())),

    toolExecutable: (program, isolation, spec, name) => checked(isolated(program, isolation, ["which", name, "--tool", spec])).pipe(Effect.map(result => result.stdout.trim())),

    taskSource: (program, isolation, task) => checked(isolated(program, isolation, ["tasks", "info", task, "--json"])).pipe(Effect.map(result => {
      const read = readJson(TaskInfo, result.stdout);

      return Result.isSuccess(read) ? read.success.source : undefined;
    })),

    runTask: (program, isolation, task) => checked(isolated(program, isolation, ["run", task])).pipe(Effect.asVoid),

    bootstrapPlan: (mise, files) => inScope(files, env => Effect.gen(function* () {
      const result = yield* checked(ran([mise, "bootstrap", "plan", "--json"], { cwd: "/", env }));
      // Output that isn't JSON reads as no document, which the plan's shape refuses.
      const plan = yield* Effect.fromResult(readJson(BootstrapPlan, Result.isSuccess(readJson(Schema.Unknown, result.stdout)) ? result.stdout : "null", result.stderr));

      return { resources: plan.resources.map(({ id, action, current }) => ({ kind: id.kind, name: id.name, action, current })), unchanged: plan.summary.unchanged };
    })),

    // mise and the prepare scripts ask for sudo's password on this terminal, and mise refuses sudo
    // when its output isn't one: so mise gets the terminal itself. Not detached, so a Ctrl+C reaches it.
    bootstrap: (mise, files) => inScope(files, env => provided(Effect.scoped(Effect.gen(function* () {
      const child = yield* ChildProcess.make(mise, ["bootstrap", "--only", "packages,files", "--yes"], { env, cwd: "/", detached: false, stdin: "inherit", stdout: "inherit", stderr: "inherit" });

      return { status: Number(yield* child.exitCode), stdout: "", stderr: "" } satisfies Ran;
    }))).pipe(
      Effect.catchTag("PlatformError", error => Effect.succeed({ status: 1, stdout: "", stderr: error.message } satisfies Ran)),
      Effect.flatMap(succeeded),
      Effect.asVoid,
    )),
  } satisfies MiseOperations;
});
