import { Data, Option, Predicate, Result, Schema, SchemaGetter } from "effect";

import type { Effect } from "effect";
import type { AppliedInputs, CheckInputs, CommandInputs, DownInputs, EntrySchema, FullSyncInputs, JsonValue, OnboardInputs, PackageInputs, PackageServices, PrepareSyncInputs, RegistryDefinition, ResolutionInputs, SettingValue, SettingsSchema, SetupContext, SyncInputs, UpInputs } from "../../../sdk/index.ts";
import { decode } from "../../parse.ts";
import { jsonValue, mappingOf, mapping, Name, recordOf, Text } from "../../schema.ts";

/**
 * One of a definition's functions as the loader calls it: an Effect in a span named for its
 * package and function, needing only the platform services, failing with an Error whose message
 * is the package's (loader/definitions/effect-definition.ts reads a definition into this).
 */
export type Called<A = unknown> = Effect.Effect<A, Error, PackageServices>;

/** A registry handle, as `ctx.registry` takes it. */
export type RegistryHandle = RegistryDefinition<EntrySchema>;

// A definition is a JavaScript object, whose optional fields may be present and undefined: such a
// field reads as absent, or as its default.

/** `schema`, or undefined where the key is absent or undefined; `message` is what a value of another type reads. */
function optionalField<S extends Schema.Top>(schema: S, message?: string) {
  const field = Schema.Union([Schema.Undefined, schema]);

  return Schema.optionalKey(message === undefined ? field : field.annotate({ message }));
}

/** `schema`, or `fallback` where the key is absent or undefined (or null, when `nullish`). */
function withDefault<S extends Schema.Top>(schema: S, fallback: () => S["Type"], message?: string, nullish = false) {
  const field = Schema.Union(nullish ? [Schema.Undefined, Schema.Null, schema] : [Schema.Undefined, schema]);

  return Schema.optionalKey(message === undefined ? field : field.annotate({ message })).pipe(
    Schema.decodeTo(Schema.toType(schema), {
      decode: SchemaGetter.transformOptional((value) => Option.some(Option.getOrUndefined(value) ?? fallback())),
      encode: SchemaGetter.transform((value) => value),
    }),
  );
}

/** A number, not NaN; `message` is what anything else reads. */
function number(message: string) {
  return Schema.Number.annotate({ message }).check(Schema.makeFilter((value) => !Number.isNaN(value), { message }, true));
}

/** One of a definition's functions, as its declared type. */
function handler<F>(message: string) {
  return Schema.declare((value: unknown): value is F => typeof value === "function", { message });
}

/**
 * How `office up` generates one of a package's secrets, once: `bytes` random bytes as `hex` or
 * `base64`, after an optional fixed `prefix`. The prefix is kept to characters an env file holds unquoted.
 */
const PackageSecret = mappingOf({
  generate: Schema.Literals(["hex", "base64"]).annotate({ message: "must be hex or base64" }),
  bytes: number("must be a number of bytes").check(Schema.isInt({ message: "must be a whole number" }), Schema.isGreaterThanOrEqualTo(16, { message: "must be at least 16" }), Schema.isLessThanOrEqualTo(1024, { message: "must be at most 1024" })),
  prefix: optionalField(Schema.String.annotate({ message: "must be text" }).check(Schema.isPattern(/^[A-Za-z0-9._:/+=-]*$/, { message: "may hold only letters, digits and . _ : / + = -" })), "must be text"),
});

/** The prefix of every variable a package's compose file gets from office: its namespace in capitals, `-` as `_`. */
export function packageVariablePrefix(namespace: string): string {
  return `${namespace.toUpperCase().replaceAll("-", "_")}_`;
}

/** The variable a package setting reaches its compose file as, such as ARTIFACT_SHARE_URL. */
export function settingVariable(namespace: string, setting: string): string {
  return `${packageVariablePrefix(namespace)}${setting.toUpperCase().replaceAll(/[^A-Z0-9]/g, "_")}`;
}

/**
 * A folder a package puts on PATH in the office's environment file: `~/…` in the home folder, an
 * absolute path, or a path in the package's own folder. Letters, digits and `. _ @ + -` only, so
 * it holds no PATH separator and nothing a shell would expand.
 */
const HostPathEntry = Schema.String.annotate({ message: "must be a folder" }).check(
  Schema.isPattern(/^(?:~\/|\/)?[A-Za-z0-9._@+-]+(?:\/[A-Za-z0-9._@+-]+)*\/?$/, { message: "must be a folder such as ~/.local/bin, /opt/tool/bin or bin (in the package), with letters, digits and . _ @ + - only" }),
  Schema.makeFilter((entry) => !entry.split("/").includes(".."), { message: "must not climb out with .." }),
);

/** Variables office's environment file sets itself, or that would change how a shell runs. */
const reservedVariables = new Set(["PATH", "HOME", "SHELL", "ENV", "BASH_ENV", "ZDOTDIR", "IFS", "NPM_CONFIG_MIN_RELEASE_AGE", "pnpm_config_minimum_release_age", "UV_EXCLUDE_NEWER", "PIP_UPLOADED_PRIOR_TO", "MISE_MINIMUM_RELEASE_AGE"]);

export const HostVariable = Schema.String.check(
  Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/, { message: "must be an environment variable name" }),
  Schema.makeFilter((name) => !reservedVariables.has(name) && !name.startsWith("OFFICE_"), { message: "is set by office itself, or changes how a shell runs" }),
);

const hostValueType = "must be text, a number or true/false";

/** A variable's value: one line of plain text, written single-quoted, so nothing in it is expanded. */
const HostValue = Schema.Union([Schema.String, number(hostValueType), Schema.Boolean]).annotate({ message: hostValueType }).pipe(
  Schema.decodeTo(Schema.String.check(Schema.isPattern(/^[^\u0000-\u001f\u007f]*$/, { message: "must be one line of plain text" })), {
    decode: SchemaGetter.transform(String),
    encode: SchemaGetter.transform((value) => value),
  }),
);

/** A file in the package, by a relative path without `..`. */
function PackageFile(extension: string, example: string) {
  return Schema.String.check(
    Schema.isPattern(new RegExp(`^[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)*\\.${extension}$`), { message: `must be a .${extension} file in the package, such as ${example}` }),
    Schema.makeFilter((path) => !path.split("/").includes(".."), { message: "must not climb out with .." }),
  );
}

/**
 * A machine a system recipe supports, as `<os-release ID>-<VERSION_ID>-<dpkg architecture>`, with
 * `-wsl` when it must be WSL: `ubuntu-24.04-amd64-wsl`.
 */
const SystemPlatform = Schema.String.check(Schema.isPattern(/^[a-z0-9]+-[0-9.]+-[a-z0-9]+(?:-wsl)?$/, { message: "must be a platform such as ubuntu-24.04-amd64-wsl" }));

const envMessage = "must map variable names to values";

/**
 * What a package sets up on the office's machine with its operating system's package
 * manager, only while `setting` (which defaults to false) is on and the machine is one of
 * `platforms`: mise `[bootstrap]` tables (`bootstrap`, a TOML file in the package) and a `prepare`
 * script that runs as their `pre-packages` hook, both written to the package's mise fragment; and
 * variables for the office's environment file. `office setup` offers to apply it from the user's
 * terminal (src/features/mise-integration/system-setup.ts); nothing else does. `prepare --check` must only say whether a run
 * would change anything (exit 0 for nothing, 100 with a line per change). `ready` lists the
 * absolute paths whose presence shows it was applied, for `office check`, and `verify`, a bash
 * script setup runs once the tools are installed, proves it works from the environment file.
 */
export const SystemBlock = mappingOf({
  setting: Schema.String,
  description: Text,
  platforms: Schema.mutable(Schema.Array(SystemPlatform)).annotate({ message: "must be a list of platforms" }).check(Schema.isMinLength(1, { message: "must name at least one platform" })),
  prepare: optionalField(PackageFile("sh", "scripts/prepare.sh")),
  verify: optionalField(PackageFile("sh", "scripts/verify.sh")),
  bootstrap: PackageFile("toml", "system/bootstrap.toml"),
  ready: Schema.mutable(Schema.Array(Schema.String.check(Schema.isPattern(/^\/[A-Za-z0-9._@+/-]+$/, { message: "must be an absolute path" })))).annotate({ message: "must be a list of absolute paths" }).check(Schema.isMinLength(1, { message: "must name at least one path" })),
  env: withDefault(recordOf(HostVariable, HostValue, envMessage), () => ({}), envMessage, true),
});

export type SystemBlock = typeof SystemBlock.Type;

/** The one variable a `spawns` label may hold, which office replaces with the office's name. */
export const spawnsOfficeName = "${OFFICE_NAME}";

/**
 * The Docker label a package's services put on the containers, networks and volumes they create
 * through the Docker socket, as `key=value`. The value holds `${OFFICE_NAME}` and nothing else to
 * interpolate, so each office's label is its own; the package's namespace has to be one of its
 * parts too (manifest check below). Keys under com.docker. are Docker's and Compose's own.
 */
const SpawnsBlock = mappingOf({
  label: Schema.String.annotate({ message: "must be a label such as tool_namespace=office-${OFFICE_NAME}-tool" }).check(
    Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]*=[A-Za-z0-9._${}-]+$/, { message: "must be one key=value label of letters, digits and . _ -, such as tool_namespace=office-${OFFICE_NAME}-tool" }),
    Schema.makeFilter((label) => !label.startsWith("com.docker."), { message: "must not use a com.docker. key, which Docker and Compose set themselves" }),
    Schema.makeFilter((label) => label.split(spawnsOfficeName).length === 2 && !/[${}]/.test(label.replace(spawnsOfficeName, "")), { message: "its value must hold ${OFFICE_NAME} once and nothing else to interpolate, so it names only this office's resources" }),
  ),
});

/** Whether `namespace` is one of the `-`, `_` or `.` separated parts of a spawns label's value. */
function spawnsNamesNamespace(label: string, namespace: string): boolean {
  const value = label.slice(label.indexOf("=") + 1).replace(spawnsOfficeName, "\0");

  // A namespace is lowercase letters, digits and dashes, so it needs no escaping.
  return new RegExp(`(?:^|[-_.\\0])${namespace}(?:$|[-_.\\0])`).test(value);
}

/** A JSON Schema's properties, as Effect derives them from a settings struct. */
type SchemaSource = { readonly [keyword: string]: JsonValue };

/**
 * A definition's `settings` that isn't a `Schema.Struct`. Kept, rather than failing the
 * definition, so its commands still read; reading the settings reports `problem` and stops every setup.
 */
export class MalformedSettings extends Data.TaggedClass("MalformedSettings")<{ readonly problem: string }> {
  constructor(problem = "must be a Schema.Struct from effect") {
    super({ problem });
  }
}

/**
 * A definition's settings: its `Schema.Struct`, and the JSON Schema Effect derives from it, which
 * says which settings it declares and of which type.
 */
export class EffectSettings extends Data.TaggedClass("EffectSettings")<{ readonly schema: SettingsSchema; readonly properties: SchemaSource }> {
  constructor(schema: SettingsSchema) {
    super({ schema, properties: derivedProperties(schema) });
  }

  /** Decoding the setting `name` alone, absent, gives false: its default is off. */
  defaultsOff(name: string): boolean {
    const field = Object.hasOwn(this.schema.fields, name) ? this.schema.fields[name] : undefined;

    if (field === undefined) {
      return false;
    }
    const decoded = Schema.decodeUnknownResult(Schema.Struct({ [name]: field }))({});

    return Result.isSuccess(decoded) && decoded.success[name] === false;
  }
}

/** The top-level properties of `schema`'s derived JSON Schema; each declared field, untyped, when Effect can't derive one. */
function derivedProperties(schema: SettingsSchema): SchemaSource {
  try {
    const { properties } = Schema.toJsonSchemaDocument(schema).schema;

    if (jsonValue(properties) && isMapping(properties)) {
      return properties;
    }
  } catch {
    // A field Effect can't describe, such as a declared one, has no JSON Schema.
  }

  return Object.fromEntries(Object.keys(schema.fields).map(key => [key, {}]));
}

/** The settings of a package that declares none: it accepts none. */
const noSettings = new EffectSettings(Schema.Struct({}));

/** A definition's settings as read: its struct, or what stands for one that isn't. */
export type DeclaredSettings = EffectSettings | MalformedSettings;

function isMapping(value: JsonValue | undefined): value is SchemaSource {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The top-level properties a definition's settings declare, by name; malformed ones declare none. */
export function settingProperties(schema: DeclaredSettings): SchemaSource {
  return Predicate.isTagged(schema, "EffectSettings") ? schema.properties : {};
}

/** Whether `name` is a top-level boolean setting whose default is false: what gates a machine's system setup, so an office opts in. */
export function defaultOffSetting(schema: DeclaredSettings, name: string): boolean {
  const property = settingProperties(schema)[name];

  return isMapping(property) && property.type === "boolean" && Predicate.isTagged(schema, "EffectSettings") && schema.defaultsOff(name);
}

/** A package command's name or alias: lowercase words separated by spaces. */
const CommandRoute = Schema.String.check(Schema.makeFilter((route) => /^[a-z][a-z0-9-]*(?: [a-z][a-z0-9-]*)*$/.test(route) || `invalid route ${JSON.stringify(route)}; expected lowercase command words separated by spaces`));

/** One line of text, which a command's summary and usage are. */
function singleLine(message: string) {
  return Schema.String.check(Schema.isMinLength(1), Schema.isPattern(/^[^\p{Cc}]+$/u, { message }));
}

/** What a package declares under one command name: its one-line summary, usage, aliases and its one handler. */
const PackageCommand = mappingOf({
  summary: singleLine("expected a single-line command summary"),
  usage: optionalField(singleLine("expected a single-line usage")),
  aliases: withDefault(Schema.mutable(Schema.Array(CommandRoute)), () => []),
  result: optionalField(handler<(inputs: CommandInputs) => Called>("expected a command handler")),
  run: optionalField(handler<(inputs: CommandInputs) => Called>("expected a command handler")),
}).check(Schema.makeFilter((command) => (command.result === undefined) !== (command.run === undefined), { message: "must declare exactly one of result or run" }));

const commandsMessage = "must map command names to commands";

/** The commands a package declares, by name; `constructor` and `prototype` are valid routes. */
const PackageCommands = recordOf(CommandRoute, PackageCommand, commandsMessage);

/** The entries of `.office/` office itself keeps, which no package may declare committed. */
const officeFolders = new Set(["cache", "data", "mise", "node_modules", "packages", "resolved", "runtime", "selection.json", "tmp", "unavailable.json", "withdrawals"]);

/** A committed folder: one plain folder name directly under `.office/`, written `.office/<name>/`, that office doesn't keep itself. */
const CommittedFolder = Schema.String.check(
  Schema.makeFilter((path) => /^\.office\/[A-Za-z0-9][A-Za-z0-9._-]*\/$/.test(path) || `${JSON.stringify(path)} is not one folder directly under .office/, written .office/<name>/`),
  Schema.makeFilter((path) => !officeFolders.has(path.slice(".office/".length, -1).toLowerCase()) || `${JSON.stringify(path)} is one of office's own folders`),
);

const committedMessage = "must be a list of folders under .office/";

const secretsMessage = "must map variable names to how each is generated";

const hostPathMessage = "must be a list of folders";

/** The settings a schema declares whose compose variable is also one of the package's secrets. */
function shadowedSettings(manifest: { namespace: string; settings: DeclaredSettings; secrets: { readonly [name: string]: typeof PackageSecret.Type } }) {
  return Object.keys(settingProperties(manifest.settings)).filter((setting) => manifest.secrets[settingVariable(manifest.namespace, setting)] !== undefined);
}

// The classes themselves, not their tags: a package's look-alike object is malformed settings.
const isDeclaredSettings = Schema.is(Schema.Union([Schema.instanceOf(EffectSettings), Schema.instanceOf(MalformedSettings)]));

// Settings that aren't a struct are a settings problem, reported when the settings are read
// (loader/definitions/settings.ts), so the rest of the definition, its commands included, still
// reads. An absent `settings` is the package declaring none; an explicit null is malformed.
const SettingsField = Schema.Unknown.pipe(
  Schema.decodeTo(Schema.declare(isDeclaredSettings), {
    decode: SchemaGetter.transform((value) => (isDeclaredSettings(value) ? value : new MalformedSettings())),
    encode: SchemaGetter.transform((value) => value),
  }),
);

const functionMessage = "must be a function in office.ts";

const appliedMessage = "must be a list of capabilities from Applied.provide";

/** What a package does for others' applied commands: each capability's id, the package's name or that name and a kebab-case suffix, once. */
function appliedCapabilities(packageName: string) {
  const Capability = mappingOf({
    id: Schema.String.annotate({ message: "must be text" }).check(Schema.makeFilter((id) => id === packageName || (id.startsWith(`${packageName}.`) && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id.slice(packageName.length + 1))) || `${JSON.stringify(id)} must be ${packageName} or start with ${packageName}. and a kebab-case name`)),
    run: handler<(inputs: AppliedInputs, arg: unknown) => Called>(functionMessage),
  }, appliedMessage);

  return withDefault(Schema.mutable(Schema.Array(Capability)).annotate({ message: appliedMessage }).check(Schema.makeFilter((list) => new Set(list.map(({ id }) => id)).size === list.length, { message: "lists a capability id twice" })), () => [], appliedMessage);
}

/**
 * The definition of the package named `name`: what can't be discovered from its folders. Its name
 * and description are in its package.json; the namespace defaults to the name.
 */
export function packageManifestSchema(packageName: string) {
  return mappingOf(
    {
      // What its services, volumes and variables are named after, when that isn't its name.
      namespace: withDefault(Name, () => packageName, "must be a name"),
      setup: optionalField(handler<(ctx: SetupContext) => Called>(functionMessage)),
      settings: withDefault(SettingsField, () => noSettings, "must be a Schema.Struct from effect"),
      commands: withDefault(PackageCommands, () => ({}), commandsMessage),
      resolve: optionalField(handler<(inputs: PackageInputs) => Called>(functionMessage)),
      requireResolved: optionalField(handler<(inputs: ResolutionInputs) => Called>(functionMessage)),
      prepareSync: optionalField(handler<(inputs: PrepareSyncInputs<Record<string, SettingValue>>) => Called<(inputs: SyncInputs) => Called>>(functionMessage)),
      sync: optionalField(handler<(inputs: SyncInputs) => Called>(functionMessage)),
      fullSync: optionalField(handler<(inputs: FullSyncInputs) => Called>(functionMessage)),
      check: optionalField(handler<(inputs: CheckInputs) => Called>(functionMessage)),
      up: optionalField(handler<(inputs: UpInputs) => Called>(functionMessage)),
      onboard: optionalField(handler<(inputs: OnboardInputs) => Called>(functionMessage)),
      down: optionalField(handler<(inputs: DownInputs) => Called>(functionMessage)),
      applied: appliedCapabilities(packageName),
      committed: withDefault(Schema.mutable(Schema.Array(CommittedFolder)).annotate({ message: committedMessage }).check(Schema.makeFilter((list) => new Set(list).size === list.length, { message: "lists a folder twice" })), () => [], committedMessage),
      secrets: withDefault(recordOf(Schema.String.check(Schema.isPattern(/^[A-Z][A-Z0-9_]*$/, { message: "must be an environment variable name in capitals" })), PackageSecret, secretsMessage), () => ({}), secretsMessage, true),
      host: optionalField(mappingOf({
        path: withDefault(Schema.mutable(Schema.Array(HostPathEntry)).annotate({ message: hostPathMessage }), () => [], hostPathMessage, true),
        env: withDefault(recordOf(HostVariable, HostValue, envMessage), () => ({}), envMessage, true),
      }), mapping),
      // The label on Docker resources its services create themselves, which `office down` removes.
      spawns: optionalField(SpawnsBlock, mapping),
      // The boolean setting without which its compose.yaml doesn't count.
      servicesSetting: optionalField(Schema.String, "must be the name of a setting"),
    },
    "must be a mapping of namespace, settings, commands, setup, resolve, requireResolved, prepareSync, sync, fullSync, check, up, onboard, down, applied, committed, secrets, host, spawns and servicesSetting",
  ).check(
    // Every compose file of the office is interpolated with the same process environment, which wins
    // over a package's own values, so a package's secrets carry its namespace.
    Schema.makeFilter((manifest) => Object.keys(manifest.secrets).every((key) => key.startsWith(packageVariablePrefix(manifest.namespace))) || { path: ["secrets"], issue: "each name must start with the package's namespace (its name unless it sets namespace:) in capitals and _ for -, such as DOOP_" }),
    Schema.makeFilter((manifest) => {
      const shadowed = shadowedSettings(manifest);

      return shadowed.length === 0 || { path: ["secrets"], issue: shadowed.map((setting) => `${settingVariable(manifest.namespace, setting)} is also the variable of the setting ${setting}`).join("; ") };
    }),
    Schema.makeFilter((manifest) => {
      const name = manifest.servicesSetting;
      const property = name === undefined ? undefined : settingProperties(manifest.settings)[name];

      return name === undefined || (isMapping(property) && property.type === "boolean") || { path: ["servicesSetting"], issue: `${name} must be a boolean setting the package declares` };
    }),
    // Two packages of an office can't share a label: namespaces are unique.
    Schema.makeFilter((manifest) => manifest.spawns === undefined || spawnsNamesNamespace(manifest.spawns.label, manifest.namespace) || { path: ["spawns", "label"], issue: "its value must name the package's namespace (its name unless it sets namespace:) as a part between - _ or ., such as office-${OFFICE_NAME}-tool" }),
  );
}

/** The definition `document` of the package named `name`, checked, with its defaults. */
export function parseManifest(name: string, document: unknown) {
  return decode(packageManifestSchema(name), document);
}

export type PackageManifest = ReturnType<typeof packageManifestSchema>["Type"];
