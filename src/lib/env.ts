// Every environment variable office reads, each a setting with its default and what it is for.
// Code yields these and reads neither `Config` nor `process.env` itself. They read through the
// running program's ConfigProvider, which reads an empty variable as unset; a test's `run` provides
// a fresh one, so a variable changed between runs shows. A text setting can't be malformed (any
// text is a value), so a ConfigError from one could only be a broken provider, a defect; a setting
// that is checked fails with an OfficeError naming its variable. A child that must inherit the
// environment is still given `process.env` whole; only reads of one variable come here.
import { homedir } from "node:os";
import { Config, ConfigProvider, Effect, Option } from "effect";
import type { Redacted } from "effect";

import { OfficeError } from "../office-error.ts";
import type { TraceTarget } from "./trace.ts";

const optional = (name: string): Effect.Effect<string | undefined> => Config.option(Config.String(name)).pipe(Effect.orDie, Effect.map(Option.getOrUndefined));

const text = (name: string): Effect.Effect<string> => Effect.map(optional(name), value => value ?? "");

/** `name` as the environment holds it now, set-but-empty included, whatever provider the program has. */
const preservingEmpty = (name: string): Effect.Effect<Option.Option<string>> =>
  Effect.suspend(() => Config.option(Config.String(name)).pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ preserveEmptyStrings: true })), Effect.orDie));

/** `name` read from the environment as it is now, not through the program's provider (see `traceTarget`). */
const fresh = (name: string): Effect.Effect<string | undefined> =>
  Effect.suspend(() => optional(name).pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv())));

// The machine's folders (`foldersOf` in features/machine/paths.ts is the rule that turns these into folders).

/** Replaces the machine record's path, for tests and scratch offices. */
export const machineRecordVariable = "OFFICE_MACHINE_RECORD";

/** Replaces the office tool's data folder on this machine, for tests and scratch offices. */
export const machineDirVariable = "OFFICE_MACHINE_DIR";

/** Replaces the systemd user unit folder office writes, for tests and scratch offices. */
export const unitDirVariable = "OFFICE_SYSTEMD_USER_DIR";

const kinds = ["CONFIG", "DATA", "STATE", "CACHE"] as const;

/** HOME; the XDG base folders; mise's own folders; the office overrides above; where Bun's installer puts Bun. */
const machineVariables = [
  "HOME",
  ...kinds.map(kind => `XDG_${kind}_HOME` as const),
  ...kinds.map(kind => `MISE_${kind}_DIR` as const),
  machineDirVariable,
  machineRecordVariable,
  unitDirVariable,
  "BUN_INSTALL",
] as const;

/** The variables the machine's folders come from; an unset or empty one is left out. */
export type MachineEnvironment = { readonly HOME: string } & { readonly [Name in (typeof machineVariables)[number]]?: string | undefined };

/** The home folder: HOME, else the account's. */
export const home: Effect.Effect<string> = Effect.flatMap(optional("HOME"), value => value === undefined ? Effect.sync(homedir) : Effect.succeed(value));

/** The machine's folder variables that are set, HOME always (`home`). */
export const machineEnvironment: Effect.Effect<MachineEnvironment> = Effect.gen(function* () {
  const env: Record<string, string> = {};

  for (const name of machineVariables) {
    const value = yield* optional(name);

    if (value !== undefined) {
      env[name] = value;
    }
  }

  return { ...env, HOME: env.HOME ?? (yield* Effect.sync(homedir)) };
});

/** XDG_CONFIG_HOME as set, for programs that read it as they find it (gh, OpenCode, SOPS). */
export const xdgConfigHome = optional("XDG_CONFIG_HOME");

/** XDG_DATA_HOME as set, for the desktop app's folders. */
export const xdgDataHome = optional("XDG_DATA_HOME");

/** XDG_CACHE_HOME as set, where the executable unpacks compose.yaml. */
export const xdgCacheHome = optional("XDG_CACHE_HOME");

// The host's programs and the user's shell.

/** The executable search path, empty when unset. */
export const path = text("PATH");

/** The user's login shell, when /proc doesn't say which shell started office. */
export const shell = text("SHELL");

/** zsh's startup folder, empty for the home folder. */
export const zdotdir = text("ZDOTDIR");

/** The temporary folder a service gets, when set. */
export const tmpdir = optional("TMPDIR");

/** The environment file's own path, which it exports, so `office check` and a shell can tell it was sourced. */
export const envFileVariable = "OFFICE_ENV_FILE";

/** The environment file this shell sourced, empty when it sourced none. */
export const sourcedEnvFile = text(envFileVariable);

/** Makes mise ignore its global conf.d, and so the office's linked tools: office warns when it is set. */
export const miseGlobalConfigFile = text("MISE_GLOBAL_CONFIG_FILE");

/** Replaces mise's global config folder office links the office's files into, for tests and scratch offices. */
export const miseConfigVariable = "OFFICE_MISE_CONFIG_DIR";

/** The `miseConfigVariable` folder, empty when unset. */
export const miseConfigOverride = text(miseConfigVariable);

/**
 * Set to `1` by a Socket Firewall wrapper for the command it runs behind sfw: a wrapper that finds it
 * set runs the real command directly, so a nested call never starts a second sfw even where a shell
 * put the wrappers' folder back on PATH (a script that sources the environment file again).
 */
export const behindSfwVariable = "OFFICE_BEHIND_SFW";

/** Whether this process runs behind Socket Firewall already (`behindSfwVariable`). */
export const behindSfw = Effect.map(text(behindSfwVariable), value => value === "1");

/** Overrides the machine's platform, for tests and scratch offices; set but empty, a platform no system block supports. */
export const systemPlatformVariable = "OFFICE_SYSTEM_PLATFORM";

/** The `systemPlatformVariable` override, an empty value kept. */
export const systemPlatform = preservingEmpty(systemPlatformVariable);

/** Whether WSL named a distribution, set or empty, which marks WSL where the kernel doesn't. */
export const wslDistroNamed = Effect.map(preservingEmpty("WSL_DISTRO_NAME"), Option.isSome);

/** The terminal's type, which picks the reporter's symbols. */
export const term = optional("TERM");

/** gh's configuration folder, when set. */
export const ghConfigOverride = optional("GH_CONFIG_DIR");

/** The global git config file git reads instead of its two usual places, when set. */
export const gitConfigGlobal = optional("GIT_CONFIG_GLOBAL");

/** Codex's folder, empty for ~/.codex. */
export const codexHome = text("CODEX_HOME");

/** The age identity SOPS decrypts with, when set. */
export const sopsAgeKeyFile = optional("SOPS_AGE_KEY_FILE");

/** What selects SOPS's age identity: SOPS_AGE_KEY_FILE, else keys.txt under XDG_CONFIG_HOME or the home folder. */
export const sopsIdentityEnvironment = Effect.all({ explicit: sopsAgeKeyFile, xdgConfigHome, home });

/** OpenCode's own config folder, when set. */
export const opencodeConfigDir = optional("OPENCODE_CONFIG_DIR");

/** Windows' ProgramData folder, where OpenCode looks for managed config there. */
export const programData = optional("ProgramData");

/** The OpenCode server's password, which otherwise comes from the office state's secrets.env. */
export const opencodePassword: Effect.Effect<Option.Option<Redacted.Redacted>> = Config.option(Config.Redacted("OPENCODE_PASSWORD")).pipe(Effect.orDie);

/** Replaces the desktop app's config folder, for tests and scratch offices. */
export const appConfigDirVariable = "OFFICE_APP_CONFIG_DIR";

/** Replaces the desktop app's panels folder, for tests and scratch offices. */
export const appPanelsDirVariable = "OFFICE_APP_PANELS_DIR";

/** The `appConfigDirVariable` folder, when set. */
export const appConfigDir = optional(appConfigDirVariable);

/** The `appPanelsDirVariable` folder, when set. */
export const appPanelsDir = optional(appPanelsDirVariable);

/** Whether `docker compose` builds add provenance attestations; office's default, `1`, leaves them out, as they change cached builds' image IDs. */
export const buildxNoDefaultAttestations = Effect.map(optional("BUILDX_NO_DEFAULT_ATTESTATIONS"), value => value ?? "1");

/** The caller's Bun flags, which the compiled evaluator keeps under its own. */
export const bunOptions = optional("BUN_OPTIONS");

/** A compiled office executable that a run from source starts its workers with, as `bin/test --compile` sets it. */
export const evaluatorVariable = "OFFICE_EVALUATOR";

/** The `evaluatorVariable` executable, an absolute path, when set. */
export const evaluatorExecutable: Effect.Effect<string | undefined, OfficeError> = Effect.flatMap(optional(evaluatorVariable), value => {
  if (value === undefined || value.startsWith("/")) {
    return Effect.succeed(value);
  }

  return Effect.fail(new OfficeError({ message: `${evaluatorVariable} is ${JSON.stringify(value)}, not an absolute path` }));
});

/**
 * The variables of `names` that are set, unset or empty ones left out: for a child that gets these
 * as they are and nothing else of the caller's. Any text is a value.
 */
export const passedOn = (names: ReadonlyArray<string>): Effect.Effect<Record<string, string>> => Effect.gen(function* () {
  const set: Record<string, string> = {};

  for (const name of names) {
    const value = yield* optional(name);

    if (value !== undefined) {
      set[name] = value;
    }
  }

  return set;
});

/**
 * The variables whose names `keep` accepts, set-but-empty included, sorted by name: for a child that
 * gets a family of them, such as every `_PORT`. Config can't list names (its environment provider
 * splits them at `_`), so this reads `process.env`.
 */
export const variablesNamed = (keep: (name: string) => boolean): Effect.Effect<Array<[string, string]>> =>
  Effect.sync(() => Object.entries(process.env).flatMap(([name, value]): Array<[string, string]> => value !== undefined && keep(name) ? [[name, value]] : []).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));

// Checked settings.

/** The port the office's Executor publishes on loopback: EXECUTOR_PORT, 41440 when unset. */
export const executorPort: Effect.Effect<string, OfficeError> = Effect.flatMap(optional("EXECUTOR_PORT"), value => {
  if (value === undefined) {
    return Effect.succeed("41440");
  }

  return /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 65_535 ? Effect.succeed(value) : Effect.fail(new OfficeError({ message: `EXECUTOR_PORT is ${JSON.stringify(value)}, not a port number from 1 to 65535` }));
});

/** GitHub's API, or a server that answers it in its place (a mirror, a test's): OFFICE_GITHUB_API_URL, an http(s) URL, without a trailing slash. */
export const githubApi: Effect.Effect<string, OfficeError> = Effect.flatMap(optional("OFFICE_GITHUB_API_URL"), value => {
  if (value === undefined) {
    return Effect.succeed("https://api.github.com");
  }

  return /^https?:\/\//i.test(value) && URL.canParse(value) ? Effect.succeed(value.replace(/\/+$/, "")) : Effect.fail(new OfficeError({ message: `OFFICE_GITHUB_API_URL is ${JSON.stringify(value)}, not an http:// or https:// URL` }));
});

// Tracing. These are read before the worker flags restore the caller's environment, so from the
// environment as it is then, not through the default provider, which copies it once on first use.

/** Records a command's spans: an absolute file path gets one JSON line per span, an http(s) URL OTLP. */
export const traceVariable = "OFFICE_TRACE";

/** The `traceparent` (W3C) a child `office` process makes its root span a child of. */
export const traceParentVariable = "OFFICE_TRACEPARENT";

/**
 * Whether OFFICE_TRACE is in the environment at all. Config's first read costs a few milliseconds
 * and `office --version` reads nothing else through it, so this alone looks at `process.env`.
 */
export const traceRequested = Effect.sync(() => traceVariable in process.env);

/** Where OFFICE_TRACE's `value` sends spans, or undefined when it names neither. */
export function traceTarget(value: string): TraceTarget | undefined {
  if (/^https?:\/\//i.test(value)) {
    return URL.canParse(value) ? { kind: "otlp", url: value.replace(/\/+$/, "") } : undefined;
  }

  return value.startsWith("/") ? { kind: "file", path: value } : undefined;
}

/** Where OFFICE_TRACE sends spans, none when it is empty. */
export const trace: Effect.Effect<Option.Option<TraceTarget>, OfficeError> = Effect.flatMap(fresh(traceVariable), value => {
  if (value === undefined) {
    return Effect.succeed(Option.none());
  }
  const target = traceTarget(value);

  return target === undefined ? Effect.fail(new OfficeError({ message: "OFFICE_TRACE is neither an absolute file path nor an http:// or https:// URL" })) : Effect.succeed(Option.some(target));
});

/** OFFICE_TRACEPARENT as set. */
export const traceParent = fresh(traceParentVariable);
