// The package API before Effect: `Package.legacy`, `Package.legacyIntegration` and
// `Registry.legacy` from `@office/sdk`, with JSON Schema settings and registries and plain or
// Promise-returning functions. The migration's adapter: packages not yet written against the Effect
// API in index.ts import their types from `@office/sdk/legacy`. Deleted, with its loader path, once
// every package is converted (effect-everywhere slice 08).
import type * as Effect from "effect/Effect";
import type { Access, AccessSource, AddContext as EffectAddContext, Entries, Entry, FullSyncInputs, ItemResult, JsonValue, OfficeInfo, OpenCodeLink, PackageInputs, Problem, RegistryRef, SettingValue, Timer, TimerState } from "./index.ts";
import { mark, markIntegration, markRegistry } from "./mark.ts";

export type { Access, AccessSource, Entries, Entry, FullSyncInputs, ItemResult, JsonValue, OfficeInfo, OpenCodeLink, PackageInputs, Problem, SettingValue, Timer, TimerState };

/** A package's settings: one JSON Schema object, whose root has `type: "object"`. */
export type SettingsSchema = { readonly type: "object"; readonly [keyword: string]: JsonValue };

/** The settings of a package that declares none. */
type NoSettings = { readonly type: "object"; readonly additionalProperties: false };

type EntryValue = null | boolean | number | string | readonly EntryValue[] | RegistryEntry | ((...args: never[]) => unknown);

/** A registry entry as a package adds it: an object that can also hold live functions. */
export type RegistryEntry = { [field: string]: EntryValue | undefined };

/**
 * A registry declaration: its id (the owning package's name, or that name and a kebab-case suffix)
 * and the schema for stored entries. Handles match by id.
 */
export type RegistryDefinition<Value extends RegistryEntry> = {
  readonly id: string;
  /** JSON Schema with an object root. Describe a function field with `{}` and check its type in `check`. */
  readonly schema: SettingsSchema;
  /** Synchronously throws to reject an entry after schema validation and defaults. */
  check?(entry: Value): undefined;
  /** What makes an entry unique: two entries with one key fail the run. Without it, equal entries are accepted. */
  key?(entry: Value): string;
  /** Where keys must be unique: across the registry (the default), or within each adding package's own entries. */
  readonly keyScope?: "office" | "package";
};

/** A registry declaration with its generated `add`, which does what its context's `add` does. */
export type Registry<Value extends RegistryEntry> = RegistryDefinition<Value> & { add: AddTo<Value> };

/** What a package may do on the host. */
export type Host = {
  /**
   * Its own systemd user timers, each named office-<office>-<package>-<id>, persistent, and run in
   * the environment an unattended run needs. Another package's, and any other unit, are out of reach.
   */
  timers: {
    /** Makes its timers equal the list: removes the others, writes and starts these. Throws in container mode. Returns the lines to print. */
    set(timers: readonly Timer[]): readonly string[];
    /** Removes all of its timers. Returns the lines to print. */
    clear(): readonly string[];
    /** What is installed for it, wanted or not, including a service left without its timer. Throws when systemd loaded one of its units from another file. */
    status(): readonly TimerState[];
  };
};

/**
 * The office's Executor, reached through the runtime, which keeps its token and the OpenCode
 * password: a package never reads either, or the office's state folder.
 */
export type ExecutorAccess = {
  /**
   * An authenticated request to the office's Executor: `path` starts with `/`, such as
   * `/api/context`, and never names another address; a redirect is refused, not followed. Resolves
   * to the parsed JSON response, or null for an empty one. When Executor answers with an error
   * status, rejects with an Error naming the method, path and status, whose numeric `status`
   * property holds it; an Error without one means Executor wasn't reached or didn't answer within
   * `options.timeout` milliseconds (default five minutes).
   */
  request<Result = unknown>(method: string, path: string, body?: JsonValue, options?: { timeout?: number }): Promise<Result>;
  /** Where the office's OpenCode server is as Executor reaches it, for an app's generated modules. */
  readonly opencode: {
    /** Its origin from Executor's side, such as `http://opencode:4096`. */
    readonly url: string;
    /** The folder its sessions are under. */
    readonly directory: string;
    readonly mode: "host" | "container";
  };
  /**
   * Links the deployed app `slug` to the OpenCode account for the server's current host, when the app
   * declares one: reuses the account another app already links for that host, or connects one with
   * the office's server password. A check's access rejects it.
   */
  linkOpenCode(slug: string): Promise<OpenCodeLink>;
};

/** What a package's command, `up` and `check` get besides their lifecycle inputs: its Executor, absent when the runtime has none. */
export type ExecutorInputs = {
  /** Absent when the runtime has no Executor token: fail naming Executor if the package needs it. */
  readonly executor?: ExecutorAccess;
};

/** What a package's `sync` and `check` get: the office, the registries to read, and its settings. */
export type Lifecycle<Settings = Readonly<Record<string, SettingValue>>> = {
  readonly office: OfficeInfo;
  readonly entries: Entries;
  readonly settings: Settings;
};

/** What a package's `sync`, `up` and its commands get: a way to change their own exclusions at once. */
export type ExclusionUpdate = {
  /**
   * Changes the office's Git exclude block now, not at the end of a whole sync: each office-relative
   * path in `remove` stops being excluded and each in `add` is excluded, literally; every other line
   * stays. Use a trailing slash in `add` to verify Git ignores a directory before it exists.
   * Throws if an addition cannot be kept out of Git. Returns one line per change.
   */
  updateExcluded(change: { add?: readonly string[]; remove?: readonly string[] }): readonly string[];
};

/** What a package's `sync` gets: also `exclude`, to keep what it placed for this machine out of commits. */
export type SyncInputs<Settings = Readonly<Record<string, SettingValue>>> = Lifecycle<Settings> & {
  /**
   * Office-relative paths this sync placed for this machine, such as links, which commits leave
   * out: sync names each one, literally, in the office's Git exclude block. Each call adds to this
   * sync's list; a path missing from it next sync stops being excluded.
   */
  exclude(paths: readonly string[]): void;
} & ExclusionUpdate;

/**
 * One item of a package's full-sync work, such as one checkout, which sync shows as a part of its
 * progress while `run` works. `output` shows a line of progress under the item. A failed result,
 * or a throw, names the package, the item and the reason, makes sync exit 1 and stops nothing else.
 */
export type SyncItem = {
  /** What the item is, unique within the package's list, such as `repos/notes`. */
  readonly item: string;
  run(output: (line: string) => void): ItemResult | Promise<ItemResult>;
};

/** What a package's `check` gets: also the host helpers, to read its timers. */
export type CheckInputs<Settings = Readonly<Record<string, SettingValue>>> = Lifecycle<Settings> & ExecutorInputs & { readonly host: Host };

/**
 * What a package's `up` gets: the office, the registries to read, its settings, the host helpers,
 * its Executor, and a way to change its own exclusions at once, which throws when the exclude block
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
};

/**
 * What a command's handler gets: the office, the registries to read, its package's settings as
 * office.yaml has them now, and the words after the command's name, exactly as typed.
 */
export type CommandInputs<Settings = Readonly<Record<string, SettingValue>>> = Lifecycle<Settings> & ExecutorInputs & {
  readonly args: readonly string[];
  /**
   * Replaces one scalar that already exists in this package's own settings in office.yaml, such as
   * `["sources", 0, "ref"]`, keeping every other character of the file. Throws, writing nothing,
   * for a path outside its settings or to no scalar, or when office.yaml or the package's settings
   * schema would reject the result. Returns the settings as they now read.
   */
  replaceSetting(path: readonly (string | number)[], value: string | number | boolean): Settings;
} & ExclusionUpdate;

/**
 * A command a package declares under its name: `office <name>` runs it. It has one handler:
 * `result` returns the text `office` prints on standard output, or `run` acts with the terminal.
 * Throw an Error to report its message on standard error and exit 1.
 */
export type Command<Settings = Readonly<Record<string, SettingValue>>> = {
  /** One line for `office --help`. */
  summary: string;
  /** What follows the name in help, such as `<path>`; the command parses its own `args`. */
  usage?: string;
  aliases?: readonly string[];
} & (
  | { result(inputs: CommandInputs<Settings>): string | Promise<string>; run?: never }
  | { run(inputs: CommandInputs<Settings>): void | Promise<void>; result?: never }
);

/** What `setup` gets: the package's validated settings, and the registries to register and add to. */
export type SetupContext<Settings = Readonly<Record<string, SettingValue>>> = {
  readonly settings: Settings;
  /** Registers a registry this package owns; its id starts with the package's name. */
  registry<Value extends RegistryEntry>(registry: RegistryDefinition<Value>): void;
  /** Adds an entry to a registry. Use the handle's `add` in package code. Gathering validates and freezes the value in place. */
  add<Value extends RegistryEntry>(registry: RegistryDefinition<Value>, value: NoInfer<Value>): void;
  /** Which packages the office selects, without loading any of them. */
  readonly providers: {
    /**
     * Whether office.yaml selects the package `name`, as office.yaml names it (`executor`, not
     * `@office/executor`); a required built-in always is. A selected package that didn't load
     * still is: that is its own failure, never absence.
     */
    selected(name: string): boolean;
    /** Throws if the office doesn't select `name`, naming what requires it and how to resolve it. */
    require(name: string, what: string): void;
  };
};

/** The part of a setup or integration context a registry's `add` needs. */
export type AddContext = Pick<SetupContext, "add">;

// `ctx.settings` from the schema. The keywords below are left to the validator: a property using
// one is loosely typed, and a root using one makes the whole object loose. A loose object's keys
// may be absent; a list with `prefixItems` is a loose list; no declared settings means no keys.
type Unclear = "$ref" | "$dynamicRef" | "if" | "then" | "else" | "oneOf" | "anyOf" | "allOf" | "not";

type UnclearRoot = "$ref" | "$dynamicRef" | "oneOf" | "anyOf" | "allOf" | "not" | "patternProperties";

type Simplify<Fields> = { [Key in keyof Fields]: Fields[Key] } & {};

type Loose = { [key: string]: SettingValue | undefined };

type TypeValue<Type, Property> =
  Type extends readonly (infer Each)[] ? TypeValue<Each, Property>
    : Type extends "boolean" ? boolean
    : Type extends "integer" | "number" ? number
    : Type extends "string" ? string
    : Type extends "null" ? null
    : Type extends "array" ? Property extends { readonly prefixItems: JsonValue } ? SettingValue[] : Property extends { readonly items: infer Items } ? PropertyValue<Items>[] : SettingValue[]
    : Type extends "object" ? Property extends { readonly properties: object } ? ObjectValue<Property> : Loose
    : SettingValue;

type PropertyValue<Property> =
  [Extract<keyof Property, Unclear>] extends [never]
    ? Property extends { readonly enum: readonly (infer Choice)[] } ? Choice
      : Property extends { readonly type: infer Type } ? TypeValue<Type, Property>
      : SettingValue
    : SettingValue;

type RequiredKey<Schema> = Schema extends { readonly required: readonly (infer Key)[] } ? Key : never;

type PresentKey<Schema, Properties, Key extends keyof Properties> =
  Key extends RequiredKey<Schema> ? Key : Properties[Key] extends { readonly default: JsonValue } ? Key : never;

type ObjectValue<Schema extends { readonly properties: object }> = Schema["properties"] extends infer Properties
  ? Simplify<
    { readonly [Key in keyof Properties as PresentKey<Schema, Properties, Key>]: PropertyValue<Properties[Key]> } &
    { readonly [Key in keyof Properties as Exclude<Key, PresentKey<Schema, Properties, Key>>]?: PropertyValue<Properties[Key]> }
  >
  : Loose;

/** The type of `ctx.settings` for a settings schema. */
export type Settings<Schema> =
  [Extract<keyof Schema, UnclearRoot>] extends [never]
    ? Schema extends { readonly properties: object } ? ObjectValue<Schema>
      : Schema extends { readonly additionalProperties: false } ? Readonly<Record<never, never>>
      : Readonly<Loose>
    : Readonly<Loose>;

/**
 * What an integration's `setup` gets: its package's validated settings, and a way to add to the
 * provider's registries as its package. It decides from the settings whether to add anything.
 */
export type IntegrationContext<Settings = Readonly<Record<string, SettingValue>>> = Pick<SetupContext<Settings>, "settings" | "add">;

/** An integration module's default export: the setup office runs, as its package, once per gathering while its provider is selected. */
export type Integration<Settings = Readonly<Record<string, SettingValue>>> = {
  setup(ctx: IntegrationContext<Settings>): void | Promise<void>;
};

/** The type of `ctx.settings` of a definition, from its `typeof`. */
type DefinitionSettings<Parent> = Parent extends { readonly settings?: infer Schema } ? Settings<NonNullable<Schema>> : never;

type Secret = { generate: "hex" | "base64"; bytes: number; prefix?: string };

/** A package definition. Its name and description are in its package.json. */
export type Definition<Schema extends SettingsSchema = NoSettings> = {
  /** The settings it accepts, as one JSON Schema. Without it, it accepts none. */
  settings?: Schema;
  /** Its commands, by name. */
  commands?: { readonly [name: string]: Command<Settings<Schema>> };
  setup?(ctx: SetupContext<Settings<Schema>>): void | Promise<void>;
  /**
   * Runs at each sync that switches and applies the package set with every selected package loaded,
   * after every `setup`, in the order packages load. Returns the lines to print. A throw stops the sync.
   */
  sync?(inputs: SyncInputs<Settings<Schema>>): readonly string[] | void | Promise<readonly string[] | void>;
  /**
   * Runs only at a full `office sync` (and the sync `office setup` and `office refresh` run), after
   * that same sync admitted and applied the package set with every selected package loaded; never
   * at `office sync --packages` or `office packages update`. Returns its items, which run
   * alongside other packages' work: one item's failure is reported and the rest go on.
   */
  fullSync?(inputs: FullSyncInputs<Settings<Schema>>): readonly SyncItem[] | Promise<readonly SyncItem[]>;
  /**
   * Text every new OpenCode and Claude Code session in the office gets, from the settings the last
   * sync applied. Runs as each session starts, so it can describe files as they are then. Empty text adds nothing.
   */
  session?(inputs: PackageInputs<Settings<Schema>>): string | Promise<string>;
  /** Runs at `office check` with every selected package loaded, and only reports: it must not write. */
  check?(inputs: CheckInputs<Settings<Schema>>): readonly Problem[] | Promise<readonly Problem[]>;
  /**
   * Runs at the end of `office up`, after the office's own work, with every selected package loaded,
   * in the order packages load. Returns the lines to print. A throw stops the later ones.
   */
  up?(inputs: UpInputs<Settings<Schema>>): readonly string[] | void | Promise<readonly string[] | void>;
  /**
   * Runs at the start of `office down`, in a shutdown process of its own, with no `setup` run and no
   * registry to read: it undoes what the package itself installed. Returns the lines to print. The
   * office's own shutdown runs after it in the `office down` process, whatever happens here.
   */
  down?(inputs: DownInputs<Settings<Schema>>): readonly string[] | void | Promise<readonly string[] | void>;
  /** Folders directly under `.office/` that are committed, such as `.office/notes/`: sync leaves each out of its exclude block. */
  committed?: readonly string[];
  /** What its services, volumes and variables are named after, when that isn't its name. */
  namespace?: string;
  secrets?: { readonly [variable: string]: Secret };
  /** Folders to put on PATH in host mode: absolute, home-relative or relative to the package. */
  host?: { path?: readonly string[] };
  spawns?: { label: string };
};

/** A package definition, as its definition module's default export. `ctx.settings` is typed from `settings`. */
export function definePackage<const Schema extends SettingsSchema = NoSettings>(definition: Definition<Schema>): Definition<Schema> {
  return mark(definition, "legacy");
}

/**
 * An integration module's default export, typed by its package's definition without loading it:
 * `Package.legacyIntegration<typeof definition>()({ setup })` with `import type definition from "./office.ts"`.
 */
export function defineIntegration<Parent extends { readonly settings?: SettingsSchema }>() {
  return (integration: Integration<DefinitionSettings<Parent>>): Integration<DefinitionSettings<Parent>> => markIntegration(integration, "legacy");
}

/** A registry handle, for the owner to register in `setup` and for any package to add to. */
export function defineRegistry<Value extends RegistryEntry>(definition: RegistryDefinition<Value>): Registry<Value> {
  const registry: Registry<Value> = { ...definition, add: addTo(definition) };

  return markRegistry(registry, "legacy");
}

/**
 * A handle's `add`, which does what its context's `add` does: an Effect package's context returns
 * the Effect that adds the entry, a legacy package's records it at once. Handles of either kind
 * take both, so a package of either kind adds to any registry.
 */
export type AddTo<Value> = {
  (ctx: EffectAddContext, value: Value): Effect.Effect<void>;
  (ctx: { add(registry: RegistryRef<Value>, value: Value): void }, value: Value): void;
};

/** The `add` of a handle with `registry`'s id. */
export function addTo<Value>(registry: { readonly id: string }): AddTo<Value> {
  const handle: RegistryRef<Value> = registry;

  function add(ctx: EffectAddContext, value: Value): Effect.Effect<void>;
  function add(ctx: { add(registry: RegistryRef<Value>, value: Value): void }, value: Value): void;
  function add(ctx: { add(registry: RegistryRef<Value>, value: Value): Effect.Effect<void> | void }, value: Value): Effect.Effect<void> | void {
    return ctx.add(handle, value);
  }

  return add;
}
