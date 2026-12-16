// Collections import Package and Registry from @office/core/sdk and export Package.declare calls.
//
// Settings and registry entries are Effect Schemas, and every function a package gives office but
// its access declaration returns an Effect, run with the platform services in `PackageServices`. A
// capability on its inputs that does work returns an Effect too, which does nothing unless yielded;
// a pure read is a plain value or function.
//
// Definitions share the installed project’s core and Effect peers.
import type { Effect, FileSystem, Path } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { Schema } from "effect";
import { markAccess, markDefinition, markIntegration } from "./mark.ts";
import { declarePackage } from "./selection.ts";
import { PackageError } from "./package-error.ts";
export { PackageError };
export type { Call, PackageMetadata, Selection } from "./selection.ts";

/** A JSON value a setting can hold. */
export type SettingValue = null | boolean | number | string | Array<SettingValue> | { [key: string]: SettingValue };

/** A JSON value as a definition writes it, readonly so a literal fits. */
export type JsonValue = null | boolean | number | string | ReadonlyArray<JsonValue> | { readonly [key: string]: JsonValue };

/** The platform services every function a package gives office may use; office provides them. */
export type PackageServices = FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner;

/** How a package's function fails: any error with a message, which office reports as one line. */
export type Failure = { readonly message: string };

/** What a function a package gives office returns: an Effect that succeeds with `A`. */
export type Run<A> = Effect.Effect<A, Failure, PackageServices>;

/**
 * A package's settings: one `Schema.Struct`, whose decoded `Type` is `ctx.settings`. Office decodes
 * office.ts's settings with it, rejecting a key it doesn't declare and applying its defaults
 * (`Schema.withDecodingDefaultKey`). Decoded settings are JSON values, as the applied settings hold them.
 */
export type SettingsSchema = Schema.Struct<{ readonly [field: string]: Schema.Decoder<unknown> }>;

const noSettings = Schema.Struct({});

/** The settings of a package that declares none. */
type NoSettings = typeof noSettings;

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
  /**
   * Whether an entry in it needs the office's host environment on this machine, as a package's
   * `host` field does. Registering the registry alone needs nothing; an entry added to it does.
   */
  readonly hostEnvironment?: boolean;
};

/** A handle's `add`: the Effect of its context's `add`, which adds the entry once it runs. */
export type AddTo<Value> = (ctx: AddContext, value: Value) => Effect.Effect<void>;

/** A registry declaration with its generated `add`. */
export type Registry<S extends EntrySchema> = RegistryDefinition<S> & { add: AddTo<S["Encoded"]> };

/** The verified collection and module-resolution directory of a contributor. */
export type PackageSource =
  | { readonly kind: "workspace"; readonly collection: string; readonly dir: string }
  | { readonly kind: "git"; readonly collection: string; readonly dir: string; readonly commit: string };

/**
 * An entry a command reads: the decoded, frozen value, who added it, and where that package is.
 * Office supplies every field but `value` from the adding package, never from what it added.
 */
export type Entry<Value> = {
  value: Value;
  readonly source: PackageSource;
  /** The adding package's name. */
  owner: string;
  /** The adding package's namespace, its name unless its definition sets one. */
  namespace: string;
  /** The adding package's settings in this run, defaults applied. */
  settings: Readonly<Record<string, SettingValue>>;
  /** The folder the adding package was loaded from in this run: read its files here. It may be staged during sync. */
  folder: string;
  /**
   * The adding package's stable delivery folder: `packages/<name>/`
   * for a package of the office's own, `.office/packages/<name>/` for one sync pulls in. Build a
   * link that must outlast this run from it.
   */
  root: string;
};

/** The office a command or lifecycle function runs in. */
export type OfficeInfo = {
  /** The office's folder, absolute. */
  readonly dir: string;
  /** Its name in office.ts. */
  readonly name: string;
  /** The command that runs office here: the executable, or a checkout's bin/office. For a script or a process a package starts. */
  readonly launcher: string;
  /** The commit identity office.ts's `git` sets, for a process the office runs unattended; absent when it sets none. */
  readonly git?: { readonly name?: string; readonly email?: string };
};

/** A timer a package wants: `run` is the words after `office --office <dir>` its service runs. */
export type Timer = { id: string; calendar: string; run: ReadonlyArray<string> };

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
    set(timers: ReadonlyArray<Timer>): Effect.Effect<ReadonlyArray<string>, PackageError>;
    /** Removes all of its timers. Succeeds with the lines to print. */
    clear(): Effect.Effect<ReadonlyArray<string>, PackageError>;
    /** What is installed for it, wanted or not, including a service left without its timer. Fails when systemd loaded one of its units from another file. */
    status(): Effect.Effect<ReadonlyArray<TimerState>, PackageError>;
  };
};

/**
 * This machine as the office sees it, for a package that starts processes outside a login shell.
 * Office keeps the machine record, PATH and firewall policy; a package reads only what they come to.
 */
export type HostMachine = {
  /** Whether the owner agreed to this office managing this machine (`office setup`). */
  readonly consented: boolean;
  /** The SHA-256 of the verified host environment file a host service loads at launch; "" when the office has none. Fails when the claimed file is missing or changed. */
  environmentDigest(): Run<string>;
  /**
   * What a process started outside a login shell, such as a scheduled run, needs to run office and
   * the office's tools: the folders for its PATH, in order, and `KEY=value` lines for the rest of its
   * environment (home, XDG and mise folders, the machine record and the like).
   */
  unattended(): Run<{ readonly path: ReadonlyArray<string>; readonly environment: ReadonlyArray<string> }>;
};

/** What reads this machine's facts: `requireResolved`, `check`, `up` and an applied capability get it. */
export type MachineFacts = {
  readonly machine: HostMachine;
};

/** Returns a registry's entries, each with its owner and folder. The frozen values are shared. */
export type Entries = <Value>(registry: RegistryRef<Value>) => ReadonlyArray<Entry<Value>>;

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
  updateExcluded(change: { add?: ReadonlyArray<string>; remove?: ReadonlyArray<string> }): Effect.Effect<ReadonlyArray<string>, PackageError>;
};

/** What a package's `sync` gets: also `exclude`, to keep what it placed for this machine out of commits. */
export type SyncInputs<Settings = Readonly<Record<string, SettingValue>>> = Lifecycle<Settings> & {
  /**
   * Office-relative paths this sync placed for this machine, such as links, which commits leave
   * out: sync names each one, literally, in the office's Git exclude block. Each call adds to this
   * sync's list; a path missing from it next sync stops being excluded.
   */
  exclude(paths: ReadonlyArray<string>): Effect.Effect<void, PackageError>;
} & ExclusionUpdate;

/** Prepare in the package's temporary directory, before any delivered package is switched. */
export type PrepareSyncInputs<S> = Lifecycle<S> & {
  readonly stagingDir: string;
  readonly resolutionKey: string;
};

/** Publish prepared outputs after all ordinary sync hooks, with the same inputs and results. */
export type PreparedSync<S> = {
  publish(inputs: SyncInputs<S>): Run<ReadonlyArray<string> | void>;
};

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

/** The office, decoded settings and machine folder scoped to one package. */
export type PackageInputs<Settings = Readonly<Record<string, SettingValue>>> = {
  readonly office: OfficeInfo;
  readonly settings: Settings;
} & MachineData;

/** Readiness checks read registry entries from the selection for this phase (the applied packages during up). */
export type ResolutionInputs<Settings = Readonly<Record<string, SettingValue>>> = Lifecycle<Settings> & {
  /** This run's package compose.yaml during up, including a held definition awaiting --upgrade. */
  readonly compose?: string;
  readonly phase: "sync" | "up" | "check";
} & MachineFacts;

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
 * The module named by Package.declare's access metadata exports Package.access as its default.
 * Its pure callback receives decoded settings and returns the sources to check before setup.
 */
export type Access = (settings: Readonly<Record<string, SettingValue>>) => ReadonlyArray<AccessSource>;

/** What a package's `check` gets: also the host helpers, to read its timers. */
export type CheckInputs<Settings = Readonly<Record<string, SettingValue>>> = Lifecycle<Settings> & { readonly host: Host } & MachineFacts;

/**
 * What a package's `up` gets: the office, the registries to read, its settings, the host helpers,
 * and a way to change its own exclusions at once, which fails when the exclude block
 * can't be changed, so an up stops before placing what it would exclude.
 */
export type UpInputs<Settings = Readonly<Record<string, SettingValue>>> = Lifecycle<Settings> & {
  /** This run's package compose.yaml during up, including a held definition awaiting --upgrade. */
  readonly compose?: string;
  readonly host: Host;
  /** True when this run applies upgrades with office up --upgrade. */
  readonly upgrade?: boolean;
  /** Whether a package's tool postinstall failed in this up. */
  toolPostinstallFailed?(packageName: string): boolean;
} & ExclusionUpdate & MachineFacts;

export type OnboardQuestion =
  | { kind: "text"; message: string; validate?: (value: string) => string | undefined }
  | { kind: "confirm"; message: string; initial?: boolean };

/** During office setup, after services start. Check interactive before asking; cancellation stops setup. */
export type OnboardInputs<Settings = Readonly<Record<string, SettingValue>>> = Lifecycle<Settings> & {
  readonly interactive: boolean;
  ask<Q extends OnboardQuestion>(question: Q): Effect.Effect<Q extends { kind: "confirm" } ? boolean : string, PackageError>;
  progress(text: string): Effect.Effect<void>;
};

/** Actions for the owner, printed once setup's checks pass. */
export type OnboardResult = { readonly nextSteps?: ReadonlyArray<string> };

/** What a package's `down` gets: no registries, since `office down` runs no `setup`. */
export type DownInputs<Settings = Readonly<Record<string, SettingValue>>> = {
  readonly office: OfficeInfo;
  readonly settings: Settings;
  readonly host: Host;
} & MachineData;

/** A result a package's `check` reports: a warning leaves `office check`'s exit status alone; a failure makes it 1. */
export type Problem = { level: "passed" | "warning" | "failed"; message: string };

export type RunningUnit = {
  readonly pid: number;
  applyUpgrade(): Run<{ readonly pid: number }>;
};

/**
 * What an applied capability's implementation gets: its own package's office, registries, settings
 * and machine folder, this machine's facts, and `caller`, the package whose applied command used it.
 * Office names the caller from the command it dispatched; the command can't choose it.
 */
export type AppliedInputs = Lifecycle & MachineFacts & { readonly caller: string };

/**
 * Something a package does for another package's applied command, with the provider's own inputs.
 * Its id starts with the provider's name, as a registry's does. The provider lists it in its
 * definition's `applied`; a command calls it with `applied.use(capability, arg)`, and office runs
 * the provider's listed `run`, never one the caller passes. `arg` comes from the caller's code:
 * check it.
 */
export type AppliedCapability<Arg, Out> = {
  readonly id: string;
  run(inputs: AppliedInputs, arg: Arg): Run<Out>;
};

export type AppliedCommand = {
  runningUnit(id: string): Run<RunningUnit | undefined>;
  installedSfw(): Run<string>;
  /** Runs `capability` of the selected package that provides it, as that package, for this command's package. Fails when no selected package provides it. */
  use<Arg, Out>(capability: AppliedCapability<Arg, Out>, arg: Arg): Run<Out>;
};

/**
 * What a command's handler gets: the office, registries, current decoded settings and arguments.
 */
export type CommandInputs<Settings = Readonly<Record<string, SettingValue>>> = Lifecycle<Settings> & {
  readonly applied?: AppliedCommand;
  readonly args: ReadonlyArray<string>;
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
  aliases?: ReadonlyArray<string>;
} & (
  | { result(inputs: CommandInputs<Settings>): Run<ResultText>; run?: never }
  | { run(inputs: CommandInputs<Settings>): Run<void>; result?: never }
);

/** What `setup` gets: the package's decoded settings, its machine folder, and the registries to register and add to. */
export type SetupContext<Settings = Readonly<Record<string, SettingValue>>> = {
  readonly settings: Settings;
  /** The package's own machine folder, as its other functions get it: capture it in what it adds rather than putting it in an entry. */
  readonly machineData: string;
  /** Registers a registry this package owns; its id starts with the package's name. */
  registry<S extends EntrySchema>(registry: RegistryDefinition<S>): Effect.Effect<void, PackageError>;
  /** Adds an entry, the schema's encoded side, to a registry. Use the handle's `add` in package code. Gathering decodes and freezes the value. */
  add<S extends EntrySchema>(registry: { readonly id: string; readonly schema: S }, value: NoInfer<S["Encoded"]>): Effect.Effect<void>;
  /** Which packages the office selects, without loading any of them. */
  readonly providers: {
    /**
     * Whether office.ts selects the package `name`, as office.ts names it (`notes`, not
     * `@office/notes`). A selected package that didn't load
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
export type IntegrationContext<Settings = Readonly<Record<string, SettingValue>>> = Pick<SetupContext<Settings>, "settings" | "machineData" | "add">;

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
  /** Explicit refresh only: update this package's resolutions, without delivering them. */
  resolve?(inputs: PackageInputs<S["Type"]>): Run<void>;
  /**
   * Read-only preflight for this phase: of the resolutions it needs, and during up of anything that
   * must stop up before any service starts, such as what its registries' entries ask for that it
   * can't do. Runs for every package before any `up`.
   */
  requireResolved?(inputs: ResolutionInputs<S["Type"]>): Run<void>;
  /** Stage outputs before delivery switches; return a publish function to apply them after all sync hooks succeed. */
  prepareSync?(inputs: PrepareSyncInputs<S["Type"]>): Run<PreparedSync<S["Type"]>>;
  /**
   * Runs at each sync that switches and applies the package set with every selected package loaded,
   * after every `setup`, in the order packages load. Succeeds with the lines to print. A failure stops the sync.
   */
  sync?(inputs: SyncInputs<S["Type"]>): Run<ReadonlyArray<string> | void>;
  /**
   * Runs only at a full `office sync` (and the sync `office setup` and `office refresh` run), after
   * that same sync admitted and applied the package set with every selected package loaded; never
   * at `office sync --packages` or `office packages update`. Succeeds with its items, which run
   * alongside other packages' work: one item's failure is reported and the rest go on.
   */
  fullSync?(inputs: FullSyncInputs<S["Type"]>): Run<ReadonlyArray<SyncItem>>;
  /** Runs at `office check` with every selected package loaded, and only reports: it must not write. */
  check?(inputs: CheckInputs<S["Type"]>): Run<ReadonlyArray<Problem>>;
  /**
   * Runs at the end of `office up`, after the office's own work, with every selected package loaded,
   * providers first: after the packages it `requires` and the providers of its active integrations.
   * Succeeds with the lines to print. A failure stops the later ones.
   */
  up?(inputs: UpInputs<S["Type"]>): Run<ReadonlyArray<string> | void>;
  /** Runs on every office setup, providers first, after up and before check. */
  onboard?(inputs: OnboardInputs<S["Type"]>): Run<OnboardResult | void>;
  /**
   * Runs at the start of `office down`, in a shutdown process of its own, with no `setup` run and no
   * registry to read: it undoes what the package itself installed, before the packages it depends on
   * (the reverse of `up`). Succeeds with the lines to print.
   * The office's own shutdown runs after it in the `office down` process, whatever happens here.
   */
  down?(inputs: DownInputs<S["Type"]>): Run<ReadonlyArray<string> | void>;
  /** What it does for other packages' applied commands (`Applied.define`), each id starting with its name. */
  applied?: ReadonlyArray<AppliedCapability<never, unknown>>;
  /** Folders directly under `.office/` that are committed, such as `.office/notes/`: sync leaves each out of its exclude block. */
  committed?: ReadonlyArray<string>;
  /** What its services, volumes and variables are named after, when that isn't its name. */
  namespace?: string;
  secrets?: { readonly [variable: string]: Secret };
  /**
   * What it adds to the office's host environment (its environment file, which the managed server
   * and package services source): folders to put on PATH, absolute, home-relative or relative to
   * the package; and variables. No two packages may set one variable.
   */
  host?: { path?: ReadonlyArray<string>; env?: { readonly [variable: string]: HostValue } };
  spawns?: { label: string };
  /**
   * The boolean setting that turns its services on; loading fails when it names no boolean setting.
   * While it is anything but true, `office up` treats the package as having no compose.yaml: it
   * starts none of them, and stops those it ran (their volumes stay) without waiting for
   * `--upgrade`. Without it, a compose.yaml always counts.
   */
  servicesSetting?: string;
};

/** Makes package definitions. */
export const Package = {
  /** Wrap a definition in a typed, yieldable selection call. */
  declare: declarePackage,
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

/** Makes applied capabilities. */
export const Applied = {
  /** A capability, for its provider to list in its definition's `applied` and for applied commands to `use`. */
  define<Arg, Out>(capability: AppliedCapability<Arg, Out>): AppliedCapability<Arg, Out> {
    return capability;
  },
};

/** Makes registry handles. */
export const Registry = {
  /** A registry handle, for the owner to register in `setup` and for any package to add to. */
  define<S extends EntrySchema>(definition: RegistryDefinition<S>): Registry<S> {
    return { ...definition, add: (ctx, value) => ctx.add(definition, value) };
  },
};
