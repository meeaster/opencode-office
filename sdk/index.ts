// @office/sdk: what a package imports to be an office package. A package's definition is
// `export default Package.define({...})`; a registry handle is `Registry.define({...})`.
//
// Settings and registry entries are Effect Schemas, and every function a package gives office but
// its access declaration returns an Effect, run with the platform services in `PackageServices`. A
// capability on its inputs that does work returns an Effect too, which does nothing unless yielded;
// a pure read is a plain value or function.
//
// The office executable registers its own copy of this module under the name `@office/sdk`, and
// its own `effect` and `effect/process`, before it loads a definition, so a package always gets
// those copies, whatever is on disk. The copy sync writes beside an office's packages gives editors
// and tsc these types; loading it throws. Named exports only: there is no default export.
import type * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import type { ChildProcessSpawner } from "effect/process";
import * as Schema from "effect/Schema";
import { markAccess, markDefinition, markIntegration } from "./mark.ts";

/** A value an office.yaml setting can hold: what YAML and JSON share. */
export type SettingValue = null | boolean | number | string | SettingValue[] | { [key: string]: SettingValue };

/** A JSON value as a definition writes it, readonly so a literal fits. */
export type JsonValue = null | boolean | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue };

/** The platform services every function a package gives office may use; office provides them. */
export type PackageServices = FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner;

/** How a package's function fails: any error with a message, which office reports as one line. */
export type Failure = { readonly message: string };

/** What a function a package gives office returns: an Effect that succeeds with `A`. */
export type Run<A> = Effect.Effect<A, Failure, PackageServices>;

/** A failure for a package that needs no error of its own: office reports its message. */
export class PackageError extends Schema.TaggedError<PackageError>()("PackageError", { message: Schema.String }) {}

/**
 * An Executor request that failed. `status` holds the error status when Executor answered with one;
 * without it, Executor wasn't reached or didn't answer in time.
 */
export class ExecutorRequestError extends Schema.TaggedError<ExecutorRequestError>()("ExecutorRequestError", {
  message: Schema.String,
  status: Schema.optionalKey(Schema.Number),
}) {}

/**
 * A package's settings: one `Schema.Struct`, whose decoded `Type` is `ctx.settings`. Office decodes
 * office.yaml's settings with it, rejecting a key it doesn't declare and applying its defaults
 * (`Schema.withDecodingDefaultKey`). Decoded settings are JSON values, as the applied settings hold them.
 */
export type SettingsSchema = Schema.Struct<{ readonly [field: string]: Schema.Decoder<unknown> }>;

/** The settings of a package that declares none. */
type NoSettings = Schema.Struct<{}>;

/** What reads or adds to a registry: its id, and the type of its entries. Handles match by id. */
export type RegistryRef<Value> = {
  readonly id: string;
  key?(entry: Value): string;
};

/** A registry's schema: the decoded `Type` is the entry type. */
export type EntrySchema = Schema.Codec<object, unknown>;

/**
 * A registry declaration: its id (the owning package's name, or that name and a kebab-case suffix)
 * and the schema of its entries. Gathering decodes each entry with the schema, rejecting a key it
 * doesn't declare and applying its defaults, and freezes the result. A rule across fields is a
 * check on the struct (`.check(Schema.makeFilter(...))`); a field holding a function is
 * `Schema.declare((value): value is Render => typeof value === "function")`.
 */
export type RegistryDefinition<S extends EntrySchema> = {
  readonly id: string;
  readonly schema: S;
  /** What makes an entry unique: two entries with one key fail the run. Without it, equal entries are accepted. */
  key?(entry: S["Type"]): string;
  /** Where keys must be unique: across the registry (the default), or within each adding package's own entries. */
  readonly keyScope?: "office" | "package";
};

/** A handle's `add`: the Effect of its context's `add`, which adds the entry once it runs. */
export type AddTo<Value> = (ctx: AddContext, value: Value) => Effect.Effect<void>;

/** A registry declaration with its generated `add`. */
export type Registry<S extends EntrySchema> = RegistryDefinition<S> & { add: AddTo<S["Encoded"]> };

/**
 * An entry a command reads: the decoded, frozen value, who added it, and where that package is.
 * Office supplies every field but `value` from the adding package, never from what it added.
 */
export type Entry<Value> = {
  value: Value;
  /** The adding package's name, or `office.yaml` for the office's own entries. */
  owner: string;
  /** The adding package's namespace, its name unless its definition sets one; `office.yaml` for the office's own entries. */
  namespace: string;
  /** The adding package's settings in this run, defaults applied; empty for the office's own entries. */
  settings: Readonly<Record<string, SettingValue>>;
  /** The folder the adding package was loaded from in this run: read its files here. It may be staged during sync. */
  folder: string;
  /**
   * The adding package's stable delivery folder: `packages/<name>/`
   * for a package of the office's own, `.office/packages/<name>/` for one sync pulls in; the
   * office's folder for office.yaml's entries. Build a link that must outlast this run from it.
   */
  root: string;
};

/** The office a command or lifecycle function runs in. */
export type OfficeInfo = {
  /** The office's folder, absolute. */
  readonly dir: string;
  /** Its name in office.yaml. */
  readonly name: string;
  /** Its OpenCode server on this machine: managed by office, or not. */
  readonly mode: "host" | "managed-host";
  /** The command that runs office here: the executable, or a checkout's bin/office. For a script or a process a package starts. */
  readonly launcher: string;
};

/** A timer a package wants: `run` is the words after `office --office <dir>` its service runs. */
export type Timer = { id: string; calendar: string; run: readonly string[] };

/**
 * One of a package's installed timers: which of its two unit files are there, what the timer file
 * says and what systemd reports. With only the service there is no timer: never active, no calendar.
 */
export type TimerState = { id: string; files: "pair" | "timer" | "service"; active: boolean; calendar: string; persistent: boolean; next?: string; last?: string };

/** What a package may do on the host. */
export type Host = {
  /**
   * Its own systemd user timers, each named office-<office>-<package>-<id>, persistent, and run in
   * the environment an unattended run needs. Another package's, and any other unit, are out of reach.
   */
  timers: {
    /** Makes its timers equal the list: removes the others, writes and starts these. Succeeds with the lines to print. */
    set(timers: readonly Timer[]): Effect.Effect<readonly string[], PackageError>;
    /** Removes all of its timers. Succeeds with the lines to print. */
    clear(): Effect.Effect<readonly string[], PackageError>;
    /** What is installed for it, wanted or not, including a service left without its timer. Fails when systemd loaded one of its units from another file. */
    status(): Effect.Effect<readonly TimerState[], PackageError>;
  };
};

/** How `linkOpenCode` left an app: it declares no OpenCode account, was already linked, was linked to an existing account, or got a new one. */
export type OpenCodeLink = { outcome: "not-required" } | { outcome: "unchanged" | "linked" | "connected"; account: string };

/**
 * The office's Executor, reached through the runtime, which keeps its token and the OpenCode
 * password: a package never reads either. Of the office's state folder, a package gets only its own
 * machine folder (`machineData`).
 */
export type ExecutorAccess = {
  /**
   * An authenticated request to the office's Executor: `path` starts with `/`, such as
   * `/api/context`, and never names another address; a redirect is refused, not followed. Succeeds
   * with the parsed JSON response, or null for an empty one, for the package to decode. Fails with an `ExecutorRequestError`
   * naming the method and path, whose `status` holds Executor's error status when it answered with
   * one; without one, Executor wasn't reached or didn't answer within `options.timeout`
   * milliseconds (default five minutes).
   */
  request(method: string, path: string, body?: JsonValue, options?: { timeout?: number }): Effect.Effect<JsonValue, ExecutorRequestError>;
  /** Where the office's OpenCode server is as Executor reaches it, for an app's generated modules. */
  readonly opencode: {
    /** Its origin from Executor's side, such as `http://host.docker.internal:4096`. */
    readonly url: string;
    /** The folder its sessions are under. */
    readonly directory: string;
  };
  /**
   * Links the deployed app `slug` to the OpenCode account for the server's current host, when the app
   * declares one: reuses the account another app already links for that host, or connects one with
   * the office's server password. A check's access fails.
   */
  linkOpenCode(slug: string): Effect.Effect<OpenCodeLink, PackageError>;
};

/** What a package's command, `up` and `check` get besides their lifecycle inputs: its Executor, absent when the runtime has none. */
export type ExecutorInputs = {
  /** Absent when the runtime has no Executor token: fail naming Executor if the package needs it. */
  readonly executor?: ExecutorAccess;
};

/** Returns a registry's entries, each with its owner and folder. The frozen values are shared. */
export type Entries = <Value>(registry: RegistryRef<Value>) => readonly Entry<Value>[];

/**
 * A package's own folder on this machine, `<state>/data/<package>/` in the office's state folder,
 * outside the office's folder and never committed: for what it keeps for this machine only, such as
 * values it generates. Office doesn't create it. Only the package's own functions and commands get
 * it; no package gets another's.
 */
export type MachineData = {
  readonly machineData: string;
};

/** What a package's `sync` and `check` get: the office, the registries to read, its settings, and its machine folder. */
export type Lifecycle<Settings = Readonly<Record<string, SettingValue>>> = {
  readonly office: OfficeInfo;
  readonly entries: Entries;
  readonly settings: Settings;
} & MachineData;

/** What a package's `sync`, `up` and its commands get: a way to change their own exclusions at once. */
export type ExclusionUpdate = {
  /**
   * Changes the office's Git exclude block now, not at the end of a whole sync: each office-relative
   * path in `remove` stops being excluded and each in `add` is excluded, literally; every other line
   * stays. Use a trailing slash in `add` to verify Git ignores a directory before it exists.
   * Fails if an addition cannot be kept out of Git. Succeeds with one line per change.
   */
  updateExcluded(change: { add?: readonly string[]; remove?: readonly string[] }): Effect.Effect<readonly string[], PackageError>;
};

/** What a package's `sync` gets: also `exclude`, to keep what it placed for this machine out of commits. */
export type SyncInputs<Settings = Readonly<Record<string, SettingValue>>> = Lifecycle<Settings> & {
  /**
   * Office-relative paths this sync placed for this machine, such as links, which commits leave
   * out: sync names each one, literally, in the office's Git exclude block. Each call adds to this
   * sync's list; a path missing from it next sync stops being excluded.
   */
  exclude(paths: readonly string[]): Effect.Effect<void, PackageError>;
} & ExclusionUpdate;

/** How one item of a package's full-sync work ended: done, with an optional summary, or failed with the reason sync names. */
export type ItemResult = { ok: true; summary?: string } | { ok: false; reason: string };

/**
 * One item of a package's full-sync work, such as one checkout, which sync shows as a part of its
 * progress while `run` works. `output` shows a line of progress under the item. A failed result,
 * or a failure, names the package, the item and the reason, makes sync exit 1 and stops nothing else.
 */
export type SyncItem = {
  /** What the item is, unique within the package's list, such as `repos/notes`. */
  readonly item: string;
  run(output: (line: string) => void): Run<ItemResult>;
};

/** What a package's `fullSync` and `session` get: the office, its settings and its machine folder. */
export type PackageInputs<Settings = Readonly<Record<string, SettingValue>>> = {
  readonly office: OfficeInfo;
  readonly settings: Settings;
} & MachineData;

/** What a package's `fullSync` gets: its inputs, and whether the sync shows full progress (`--verbose`), such as Git's progress meter, in its items' output. */
export type FullSyncInputs<Settings = Readonly<Record<string, SettingValue>>> = PackageInputs<Settings> & {
  readonly verbose: boolean;
};

/** A repository a package will read or push to, which `office setup` reads before cloning anything. */
export type AccessSource = {
  /** What it is within the package, for setup's messages, such as `source 2` or `notes`. */
  readonly name: string;
  /** Its URL, as Git clones it. */
  readonly url: string;
  /** `read-write` when the office pushes to it, so setup plans a login that can. */
  readonly access: "read" | "read-write";
};

/**
 * A package's access declaration: the module its package.json names in `office.access`, whose
 * default export is `Package.access(settings => [...])`. It runs before the package set exists,
 * on a fresh office included, so it imports only `effect`, `@office/sdk` and the package's own
 * files, and decodes the settings it reads itself: they are office.yaml's, not yet decoded with
 * the schema. It is pure: it returns the list, not an Effect.
 */
export type Access = (settings: Readonly<Record<string, SettingValue>>) => readonly AccessSource[];

/** What a package's `check` gets: also the host helpers, to read its timers. */
export type CheckInputs<Settings = Readonly<Record<string, SettingValue>>> = Lifecycle<Settings> & ExecutorInputs & { readonly host: Host };

/**
 * What a package's `up` gets: the office, the registries to read, its settings, the host helpers,
 * its Executor, and a way to change its own exclusions at once, which fails when the exclude block
 * can't be changed, so an up stops before placing what it would exclude.
 */
export type UpInputs<Settings = Readonly<Record<string, SettingValue>>> = Lifecycle<Settings> & ExecutorInputs & {
  readonly host: Host;
  /** Whether a package's tool postinstall failed in this up. */
  toolPostinstallFailed?(packageName: string): boolean;
} & ExclusionUpdate;

/** What a package's `down` gets: no registries, since `office down` runs no `setup`. */
export type DownInputs<Settings = Readonly<Record<string, SettingValue>>> = {
  readonly office: OfficeInfo;
  readonly settings: Settings;
  readonly host: Host;
} & MachineData;

/** A problem a package's `check` reports: a warning leaves `office check`'s exit status alone; a failure makes it 1. */
export type Problem = { level: "warning" | "failed"; message: string };

/**
 * What a command's handler gets: the office, the registries to read, its package's settings as
 * office.yaml has them now, and the words after the command's name, exactly as typed.
 */
export type CommandInputs<Settings = Readonly<Record<string, SettingValue>>> = Lifecycle<Settings> & ExecutorInputs & {
  readonly args: readonly string[];
  /**
   * Replaces one scalar that already exists in this package's own settings in office.yaml, such as
   * `["sources", 0, "ref"]`, keeping every other character of the file. Fails, writing nothing,
   * for a path outside its settings or to no scalar, or when office.yaml or the package's settings
   * schema would reject the result. Succeeds with the settings as they now read.
   */
  replaceSetting(path: readonly (string | number)[], value: string | number | boolean): Effect.Effect<Settings, PackageError>;
} & ExclusionUpdate;

/**
 * What a `result` handler succeeds with: text, which `office` prints with a newline added when it
 * doesn't end in one, or `{ exact }`, text printed exactly as it is, such as a value a caller reads
 * whole.
 */
export type ResultText = string | { readonly exact: string };

/**
 * A command a package declares under its name: `office <name>` runs it. It has one handler:
 * `result` succeeds with the text `office` prints on standard output (see `ResultText`), or `run`
 * acts with the terminal. A failure reports its message on standard error and exits 1.
 */
export type Command<Settings = Readonly<Record<string, SettingValue>>> = {
  /** One line for `office --help`. */
  summary: string;
  /** What follows the name in help, such as `<path>`; the command parses its own `args`. */
  usage?: string;
  aliases?: readonly string[];
} & (
  | { result(inputs: CommandInputs<Settings>): Run<ResultText>; run?: never }
  | { run(inputs: CommandInputs<Settings>): Run<void>; result?: never }
);

/** What `setup` gets: the package's decoded settings, and the registries to register and add to. */
export type SetupContext<Settings = Readonly<Record<string, SettingValue>>> = {
  readonly settings: Settings;
  /** Registers a registry this package owns; its id starts with the package's name. */
  registry<S extends EntrySchema>(registry: RegistryDefinition<S>): Effect.Effect<void, PackageError>;
  /** Adds an entry, the schema's encoded side, to a registry. Use the handle's `add` in package code. Gathering decodes and freezes the value. */
  add<S extends EntrySchema>(registry: { readonly id: string; readonly schema: S }, value: NoInfer<S["Encoded"]>): Effect.Effect<void>;
  /** Which packages the office selects, without loading any of them. */
  readonly providers: {
    /**
     * Whether office.yaml selects the package `name`, as office.yaml names it (`executor`, not
     * `@office/executor`); a required built-in always is. A selected package that didn't load
     * still is: that is its own failure, never absence.
     */
    selected(name: string): boolean;
    /** Fails if the office doesn't select `name`, naming what requires it and how to resolve it. */
    require(name: string, what: string): Effect.Effect<void, PackageError>;
  };
};

/** The part of a setup or integration context a registry's `add` needs. */
export type AddContext = Pick<SetupContext, "add">;

/**
 * What an integration's `setup` gets: its package's decoded settings, and a way to add to the
 * provider's registries as its package. It decides from the settings whether to add anything.
 */
export type IntegrationContext<Settings = Readonly<Record<string, SettingValue>>> = Pick<SetupContext<Settings>, "settings" | "add">;

/** An integration module's default export: the setup office runs, as its package, once per gathering while its provider is selected. */
export type Integration<Settings = Readonly<Record<string, SettingValue>>> = {
  setup(ctx: IntegrationContext<Settings>): Run<void>;
};

/** The type of `ctx.settings` of a definition, from its `typeof`. */
type DefinitionSettings<Parent> = Parent extends Definition<infer S> ? S["Type"] : never;

type HostValue = string | number | boolean;

type Secret = { generate: "hex" | "base64"; bytes: number; prefix?: string };

/** A package definition. Its name and description are in its package.json. */
export type Definition<S extends SettingsSchema = NoSettings> = {
  /** The settings it accepts, as one `Schema.Struct`. Without it, it accepts none. */
  settings?: S;
  /** Its commands, by name. */
  commands?: { readonly [name: string]: Command<S["Type"]> };
  setup?(ctx: SetupContext<S["Type"]>): Run<void>;
  /**
   * Runs at each sync that switches and applies the package set with every selected package loaded,
   * after every `setup`, in the order packages load. Succeeds with the lines to print. A failure stops the sync.
   */
  sync?(inputs: SyncInputs<S["Type"]>): Run<readonly string[] | void>;
  /**
   * Runs only at a full `office sync` (and the sync `office setup` and `office refresh` run), after
   * that same sync admitted and applied the package set with every selected package loaded; never
   * at `office sync --packages` or `office packages update`. Succeeds with its items, which run
   * alongside other packages' work: one item's failure is reported and the rest go on.
   */
  fullSync?(inputs: FullSyncInputs<S["Type"]>): Run<readonly SyncItem[]>;
  /**
   * Text every new OpenCode and Claude Code session in the office gets, from the settings the last
   * sync applied. Runs as each session starts, so it can describe files as they are then. Empty text adds nothing.
   */
  session?(inputs: PackageInputs<S["Type"]>): Run<string>;
  /** Runs at `office check` with every selected package loaded, and only reports: it must not write. */
  check?(inputs: CheckInputs<S["Type"]>): Run<readonly Problem[]>;
  /**
   * Runs at the end of `office up`, after the office's own work, with every selected package loaded,
   * in the order packages load. Succeeds with the lines to print. A failure stops the later ones.
   */
  up?(inputs: UpInputs<S["Type"]>): Run<readonly string[] | void>;
  /**
   * Runs at the start of `office down`, in a shutdown process of its own, with no `setup` run and no
   * registry to read: it undoes what the package itself installed. Succeeds with the lines to print.
   * The office's own shutdown runs after it in the `office down` process, whatever happens here.
   */
  down?(inputs: DownInputs<S["Type"]>): Run<readonly string[] | void>;
  /** Folders directly under `.office/` that are committed, such as `.office/notes/`: sync leaves each out of its exclude block. */
  committed?: readonly string[];
  /** What its services, volumes and variables are named after, when that isn't its name. */
  namespace?: string;
  secrets?: { readonly [variable: string]: Secret };
  /**
   * What it adds to the office's host environment (its environment file, which the managed server
   * and package services source): folders to put on PATH, absolute, home-relative or relative to
   * the package; and variables, each a value or `{ value, when }`, where `when: "managed-host"`
   * sets it only while office manages the OpenCode server. No two packages may set one variable.
   */
  host?: { path?: readonly string[]; env?: { readonly [variable: string]: HostValue | { value: HostValue; when?: OfficeInfo["mode"] } } };
  spawns?: { label: string };
};

/** Makes package definitions. */
export const Package = {
  /** A package definition, as its definition module's default export. `ctx.settings` is the `Type` of `settings`. */
  define<S extends SettingsSchema = NoSettings>(definition: Definition<S>): Definition<S> {
    return markDefinition(definition);
  },
  /**
   * An integration module's default export, typed by its package's definition without loading it:
   * `Package.integration<typeof definition>()({ setup })` with `import type definition from "./office.ts"`.
   */
  integration<Parent extends Definition<SettingsSchema>>() {
    return (integration: Integration<DefinitionSettings<Parent>>): Integration<DefinitionSettings<Parent>> => markIntegration(integration);
  },
  /** An access declaration module's default export; see `Access`. */
  access(access: Access): Access {
    return markAccess(access);
  },
};

/** Makes registry handles. */
export const Registry = {
  /** A registry handle, for the owner to register in `setup` and for any package to add to. */
  define<S extends EntrySchema>(definition: RegistryDefinition<S>): Registry<S> {
    return { ...definition, add: (ctx, value) => ctx.add(definition, value) };
  },
};
