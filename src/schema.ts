// The shape of office.yaml, shared by the CLI and the office plugin (which is bundled with it, so
// an office needs no packages), and the Effect Schema pieces other files compose: the scalars
// office's files share (`Name`, `Text`, `Version`, `Age`, …) and helpers for mappings, records and
// defaults that read as office's messages do. Decoding returns the checked config, or one error per
// problem, each naming the field and what it expected.
import { Effect, Option, Result, Schema, SchemaGetter, Struct } from "effect";
import * as v from "valibot";

import type { SettingValue as Setting } from "../sdk/index.ts";

export type SettingValue = Setting;

/** A string: `type` is what a non-string reads, and `message` what one that doesn't match `pattern` reads. */
function patternOf(type: string, pattern: RegExp, message: string) {
  return Schema.String.annotate({ message: type }).check(Schema.isPattern(pattern, { message }));
}

export const Name = patternOf("must be a name", /^[a-z0-9][a-z0-9-]*$/, "must be lowercase letters, digits and dashes");

export const Text = Schema.String.annotate({ message: "must be text" }).check(Schema.isMinLength(1, { message: "must not be empty" }));

/** A release version such as 2.3.0 or 2.0.0-beta.49. YAML reads 2.3 as a number, so quote such a version. */
export const Version = patternOf("must be a version such as 2.3.0", /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/, "must be a version such as 2.3.0");

/** A minimum release age, as mise reads it: hours, days or weeks. */
export const Age = patternOf("must be an age such as 1d", /^\d+[hdw]$/, "must be an age such as 36h, 1d or 2w");

// kept for src/cli.ts until its unit lands
export const age = v.custom<string>(Schema.is(Age));

const trueOrFalse = "must be true or false";

export const mapping = "must be a mapping of the fields this schema knows";

interface MissingKeyMessage extends Struct.Lambda {
  <S extends Schema.Top>(schema: S): S["Rebuild"];
  readonly "~lambda.out": this["~lambda.in"] extends Schema.Top ? this["~lambda.in"]["Rebuild"] : never;
}

/** A mapping of exactly `fields`: a value that isn't a mapping, an unknown key and a missing key each read `message`. */
export function mappingOf<const Fields extends Schema.Struct.Fields>(fields: Fields, message: string = mapping) {
  const keyed = Struct.map(fields, Struct.lambda<MissingKeyMessage>((field) => field.pipe(Schema.annotateKey({ messageMissingKey: message }))));

  return Schema.Struct(keyed).annotate({ message, messageUnexpectedKey: message });
}

/**
 * `schema`, or `fallback` where the key is absent or null (as YAML reads an empty value); `message`
 * is what any other value reads (without one, `schema`'s own issue). Not `withDecodingDefaultKey`,
 * which first decodes the value's encoded form without its checks, so one item's wrong type would
 * hide another item's failed check.
 */
export function orDefault<S extends Schema.Top>(schema: S, fallback: () => S["Type"], message?: string) {
  const nullable = Schema.NullOr(schema);

  return Schema.optionalKey(message === undefined ? nullable : nullable.annotate({ message })).pipe(
    Schema.decodeTo(Schema.toType(schema), {
      decode: SchemaGetter.transformOptional((value) => Option.some(Option.getOrNull(value) ?? fallback())),
      encode: SchemaGetter.transform((value) => value),
    }),
  );
}

/** A list of `item` with no name twice, empty where office.yaml gives none. */
function namedList<S extends Schema.Top & { readonly Type: { readonly name: string } }>(item: S) {
  const message = "must be a list";
  const list = Schema.mutable(Schema.Array(item)).annotate({ message }).check(Schema.makeFilter((items) => new Set(items.map((each) => each.name)).size === items.length, { message: "lists a name twice" }));

  return orDefault(list, () => [], message);
}

/** Each key of a record decoded by `key`, its issues reported at that key. */
export function keysAre<Value>(key: Schema.ConstraintDecoder<string>) {
  return Schema.makeFilter<{ readonly [key: string]: Value }>((record, _ast, options) =>
    Object.keys(record).flatMap((entry) => {
      const result = Schema.decodeUnknownResult(key, options)(entry);

      return Result.isFailure(result) ? [{ path: [entry], issue: result.failure.issue }] : [];
    }),
  );
}

/**
 * A mapping whose keys decode by `key` and values by `value`; `message` is what a value that isn't
 * a mapping reads. A bad key and a bad value are both reported, each at its entry; `keysAre`
 * reports keys only once every value decodes.
 */
export function recordOf<V extends Schema.Decoder<unknown, never>>(key: Schema.ConstraintDecoder<string>, value: V, message: string) {
  const entries = Schema.Record(Schema.String, Schema.Unknown)
    .annotate({ message })
    .check(
      Schema.makeFilter((record, _ast, options) =>
        Object.entries(record).flatMap(([entry, item]) => {
          const at = (result: Result.Result<unknown, Schema.SchemaError>) => (Result.isFailure(result) ? [{ path: [entry], issue: result.failure.issue }] : []);

          return [...at(Schema.decodeUnknownResult(key, options)(entry)), ...at(Schema.decodeUnknownResult(value, options)(item))];
        }),
      ),
    );

  return entries.pipe(Schema.decodeTo(Schema.Record(Schema.String, value)));
}

/** A mapping with `fields` that keeps the keys it doesn't declare, whatever the decode options. */
export function looseStruct<const Fields extends Schema.Struct.Fields>(fields: Fields) {
  return Schema.StructWithRest(Schema.Struct(fields), [Schema.Record(Schema.String, Schema.Unknown)]);
}

export const Repository = mappingOf({
  name: Name,
  url: Text,
  ref: Schema.optionalKey(Text),
  description: Schema.optionalKey(Text),
});

// The office package's plugin is linked under this name, so a cloned plugin there would fight `office sync`.
const reservedPlugins = ["office"];

const Plugin = mappingOf({
  name: Name.check(Schema.makeFilter((value) => !reservedPlugins.includes(value), { message: "is one of the tool's own plugins" })),
  repo: Text,
  ref: Schema.optionalKey(Text),
});

export const managedAgentEnvironment = { OPENCODE_DISABLE_AUTOUPDATE: "1", DISABLE_AUTOUPDATER: "1" };

const reservedServerVariables = new Set(["PATH", "HOME", "SHELL", "ENV", "BASH_ENV", "ZDOTDIR", "IFS", "TMPDIR", "OPENCODE_PASSWORD", "OPENCODE_SERVER_PASSWORD", "OPENCODE_PTY_HANDOFF", ...Object.keys(managedAgentEnvironment)]);

export const ServerVariable = Schema.String.check(
  Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/, { message: "must be an environment variable name" }),
  Schema.makeFilter((key) => !reservedServerVariables.has(key) && !/^(OFFICE_|XDG_|SOPS_|LD_)/.test(key), { message: "is reserved for server startup" }),
);

const managedOrigin = "a managed server needs a loopback HTTP origin, such as http://127.0.0.1:49374";

const HostOpencode = Schema.Struct({
  mode: Schema.Literal("host"),
  url: Text.check(Schema.makeFilter((value) => URL.canParse(value), { message: "must be a URL such as http://127.0.0.1:49374" })),
  managed: Schema.Boolean.annotate({ message: trueOrFalse }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  listen_host: Schema.optionalKey(Schema.Literal("0.0.0.0")),
  env_commands: Schema.optionalKey(Schema.Record(Schema.String, Text).annotate({ message: "must map variable names to shell commands" }).check(keysAre(ServerVariable))),
}).check(
  Schema.makeFilter((host) => host.managed || host.env_commands === undefined || { path: ["env_commands"], issue: "requires opencode.managed: true" }),
  Schema.makeFilter((host) => host.listen_host === undefined || host.managed || { path: ["listen_host"], issue: "requires opencode.managed: true" }),
  Schema.makeFilter((host) => host.listen_host === undefined || new URL(host.url).hostname !== "[::1]" || { path: ["url"], issue: "an IPv4 listener needs an IPv4 loopback URL" }),
  Schema.makeFilter((host) => {
    if (!host.managed) return true;

    const url = new URL(host.url);

    return (url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) && url.href === `${url.origin}/`) || { path: ["url"], issue: managedOrigin };
  }),
);

const opencodeMessage = "must be container, or { mode: host, url: <the server's URL> }";

const Opencode = orDefault(
  Schema.Union([Schema.Literal("container").annotate({ message: opencodeMessage }), Schema.Struct({ mode: Schema.Literal("container") }), HostOpencode]).annotate({ message: opencodeMessage }),
  () => "container" as const,
  opencodeMessage,
);

/**
 * The tools whose versions an office pins in office.yaml. sfw is Socket Firewall, which every
 * package download goes through (src/features/tools/sfw.ts).
 */
export const pinnedTools = ["opencode", "claude", "codex", "executor", "mise", "sfw"] as const;

export type PinnedTool = (typeof pinnedTools)[number];

/** The minimum release age when office.yaml sets none: for package managers, mise, and every runtime without its own. */
export const defaultReleaseAge = "3d";

/** Check the YAML boundary before decoding a mapping's typed fields: one issue per unknown key, at the mapping. */
function mappingKeys(message: string, allowed: readonly string[], explain: (key: string) => string) {
  return Schema.Record(Schema.String, Schema.Unknown)
    .annotate({ message })
    .check(Schema.makeFilter((value) => Object.keys(value).filter((key) => !allowed.includes(key)).map(explain)));
}

const RuntimeEntry = Schema.Struct({ version: Schema.optionalKey(Version), minimum_release_age: Schema.optionalKey(Age), enabled: Schema.optionalKey(Schema.Boolean.annotate({ message: trueOrFalse })) });

/**
 * One runtime under `tools`: a version, or a mapping of `version` and `minimum_release_age` (sfw
 * also takes `enabled`). Both forms decode to the mapping.
 */
function runtimeEntry(tool: PinnedTool) {
  const keys = tool === "sfw" ? ["version", "minimum_release_age", "enabled"] : ["version", "minimum_release_age"];
  const described = tool === "sfw" ? "version, minimum_release_age and enabled" : "version and minimum_release_age";
  const message = `must be a version such as 2.3.0, or a mapping of ${described}`;
  const entry = mappingKeys(message, keys, (key) => (key === "enabled" ? "has enabled, which only sfw (Socket Firewall) has" : `has an unknown key ${key}: an entry maps ${described}`)).pipe(Schema.decodeTo(RuntimeEntry));
  // The mapping comes first, so the union encodes an entry as one.
  const pinned = Version.pipe(Schema.decodeTo(RuntimeEntry, { decode: SchemaGetter.transform((pin) => ({ version: pin })), encode: SchemaGetter.forbidden(() => "a runtime encodes as a mapping") }));

  return Schema.Union([entry, pinned]).annotate({ message });
}

const toolsMessage = "must be a mapping of opencode, claude, codex, executor, mise and sfw";

/**
 * The runtimes an office runs: each a version or a mapping with its own release age, which
 * otherwise is the office's `minimum_release_age` (default 3d).
 */
const Tools = Schema.NullOr(
  mappingKeys(toolsMessage, pinnedTools, (key) => `has an unknown key ${key}: tools maps opencode, claude, codex, executor, mise and sfw`).pipe(
    Schema.decodeTo(
      Schema.Struct({
        opencode: Schema.optionalKey(runtimeEntry("opencode")),
        claude: Schema.optionalKey(runtimeEntry("claude")),
        codex: Schema.optionalKey(runtimeEntry("codex")),
        executor: Schema.optionalKey(runtimeEntry("executor")),
        mise: Schema.optionalKey(runtimeEntry("mise")),
        sfw: Schema.optionalKey(runtimeEntry("sfw")),
      }),
    ),
  ),
).annotate({ message: toolsMessage });

/**
 * What a package from a repository follows when `office packages update` advances its pin: a
 * branch name, or a pattern of stable SemVer tags with `*`, such as `v2.*`, of which the highest
 * version wins.
 */
const trackMessage = "must be a branch such as main, or a tag pattern such as v2.*";

const Track = Text.check(
  Schema.isPattern(/^[A-Za-z0-9._\/*+-]+$/, { message: trackMessage }),
  Schema.makeFilter((value) => !value.split("/").includes("..") && !value.startsWith("/") && !value.endsWith("/"), { message: trackMessage }),
);

export const ScalarSetting = Schema.Union([Schema.String, Schema.Finite, Schema.Boolean]).annotate({ message: "must be text, a number or true/false" });

const isScalarSetting = Schema.is(ScalarSetting);

/** YAML aliases may form cycles; only data that survives the applied settings snapshot's JSON belongs here. */
export function jsonValue(value: unknown, ancestors = new Set<object>()): value is SettingValue {
  if (value === null || isScalarSetting(value)) return true;

  if (typeof value !== "object" || ancestors.has(value)) return false;

  if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return false;

  ancestors.add(value);

  const valid = Object.values(value).every((item) => jsonValue(item, ancestors));

  ancestors.delete(value);

  return valid;
}

export const SettingValue = Schema.declare((value): value is SettingValue => jsonValue(value), { message: "must be JSON-compatible YAML" });

const settingsMessage = "must map setting names to values";

/** Names no package may have, for the mise fragment sync writes as `.office/mise/<name>.toml`. */
const reservedPackageNames = ["machine", "config", "mise"];

type PackageFields = { name: string; repo?: string; path?: string; ref?: string; track?: string };

type Settings = { readonly [key: string]: SettingValue };

type PackageSource = { repo: string; path: string; ref: string; track: string | undefined };

type PackageInput = PackageFields & { settings?: Settings; minimum_release_age?: string };

/** An entry as the CLI uses it: the rules make repo, path and ref all present or all absent, which `source` carries as a type. */
type PackageEntryValue = { name: string; settings: Settings; source: PackageSource | undefined; minimumReleaseAge?: string };

function packageEntryValue({ name: packageName, settings, repo, path, ref, track: follows, minimum_release_age: releaseAge }: PackageInput): PackageEntryValue {
  const value: PackageEntryValue = { name: packageName, settings: settings ?? {}, source: repo !== undefined && path !== undefined && ref !== undefined ? { repo, path, ref, track: follows } : undefined };

  if (releaseAge !== undefined) value.minimumReleaseAge = releaseAge;

  return value;
}

/** An entry as office.yaml writes it. */
function packageEntryFields({ name: packageName, settings, source, minimumReleaseAge }: PackageEntryValue): PackageInput & { settings: Settings } {
  const fields: PackageInput & { settings: Settings } = { name: packageName, settings };

  if (source !== undefined) {
    fields.repo = source.repo;
    fields.path = source.path;
    fields.ref = source.ref;

    if (source.track !== undefined) fields.track = source.track;
  }

  if (minimumReleaseAge !== undefined) fields.minimum_release_age = minimumReleaseAge;

  return fields;
}

// A package copied from a folder of another repository at a ref, or, without `repo`, one of the
// tool's built-in packages or a package authored in the office under packages/<name>/.
const PackageEntryFields = mappingOf({
  // A package's mise setup goes in .office/mise/<name>.toml. mise loads mise/config.toml and mise.toml
  // in place below .office/, which would make config and mise project config there, and machine
  // would be read as the office's own machine.toml.
  name: Name.check(
    Schema.makeFilter((value) => !reservedPackageNames.includes(value), {
      message: "is reserved: machine.toml at the office root is the office's own machine-wide mise file, and mise would load .office/mise/config.toml or mise.toml by itself",
    }),
  ),
  repo: Schema.optionalKey(Text),
  path: Schema.optionalKey(Text),
  ref: Schema.optionalKey(Text),
  // What `office packages update` moves ref to; without it, ref stays where it is.
  track: Schema.optionalKey(Track),
  settings: orDefault(Schema.Record(Schema.String, SettingValue).annotate({ message: settingsMessage }), () => ({}), settingsMessage),
  // The owner's release age for the tools this package requires, in place of the office's.
  minimum_release_age: Schema.optionalKey(Age),
}).check(
  Schema.makeFilter((entry) => (entry.repo === undefined ? entry.path === undefined && entry.ref === undefined : entry.path !== undefined && entry.ref !== undefined), {
    message: "needs repo, path and ref together, or none of them for a built-in package or one in packages/<name>/",
  }),
  Schema.makeFilter((entry) => entry.track === undefined || entry.repo !== undefined, { message: "track needs repo, path and ref: only a package from another repository follows a branch or tags" }),
  Schema.makeFilter((entry) => entry.name !== "office" || entry.repo === undefined, { message: "the required office package is built in: its entry can only configure settings" }),
);

const PackageEntry = PackageEntryFields.pipe(
  Schema.decodeTo(
    Schema.Struct({
      name: Schema.String,
      settings: Schema.Record(Schema.String, SettingValue),
      source: Schema.UndefinedOr(Schema.Struct({ repo: Schema.String, path: Schema.String, ref: Schema.String, track: Schema.UndefinedOr(Schema.String) })),
      minimumReleaseAge: Schema.optionalKey(Schema.String),
    }),
    {
      decode: SchemaGetter.transform(packageEntryValue),
      encode: SchemaGetter.transform(packageEntryFields),
    },
  ),
);

/** valibot's email pattern, which office's email fields have always used. */
export const emailPattern = /^[\w+-]+(?:\.[\w+-]+)*@[\da-zA-Z]+(?:[.-][\da-zA-Z]+)*\.[a-zA-Z]{2,}$/u;

// The office's commit identity, set as git defaults where the office runs git (repository config
// still overrides), and how HTTPS remotes authenticate: `gh` shares the host's gh login.
const Git = mappingOf(
  {
    name: Schema.optionalKey(Text),
    email: Schema.optionalKey(Text.check(Schema.isPattern(emailPattern, { message: "must be an email address" }))),
    credentials: Schema.optionalKey(Schema.Literal("gh").annotate({ message: "must be gh, the host's GitHub CLI login" })),
  },
  "must be a mapping of name, email and credentials",
).check(Schema.makeFilter((value) => (value.name === undefined) === (value.email === undefined), { message: "needs both name and email, or neither" }));

export const PackageEntries = namedList(PackageEntry);

export const OfficeConfig = mappingOf(
  {
    name: Name,
    state: Schema.optionalKey(Text),
    opencode: Opencode,
    executor: Schema.optionalKey(
      mappingOf({
        // The app whose `notifications.send` gets the office's own job notifications, by slug.
        notifications: Schema.optionalKey(Name),
      }),
    ),
    git: Schema.optionalKey(Git),
    secrets: Schema.optionalKey(Schema.Struct({ executor_owner: Schema.optionalKey(Text), server: Schema.optionalKey(Text) })),
    // How old a release must be before anything takes it: package managers, mise and its tools, and
    // each runtime under tools without an age of its own.
    minimum_release_age: Schema.optionalKey(Age),
    tools: Schema.optionalKey(Tools),
    references: namedList(Repository),
    plugins: namedList(Plugin),
    packages: PackageEntries,
  },
  "must be a mapping of name, state, opencode, executor, git, secrets, minimum_release_age, tools, references, plugins and packages",
).check(
  Schema.makeFilter(({ secrets, opencode }) => secrets?.server === undefined || (opencode !== "container" && opencode.mode === "host" && opencode.managed) || { path: ["secrets", "server"], issue: "requires opencode.managed: true in host mode" }),
);

export type OfficeConfig = typeof OfficeConfig.Type;

/** A runtime as an office runs it: its version (undefined: the tool's default) and how old a release upgrade-tools takes must be. */
type Runtime = { version: string | undefined; minimumReleaseAge: string };

/** `tools` from office.yaml, with its defaults. */
export type ResolvedTools = {
  /** The age for package managers, mise and mise tools, and each runtime without its own. */
  minimumReleaseAge: string;
  runtimes: Record<PinnedTool, Runtime>;
  /** Whether office.yaml pins versions, which office.lock then verifies; without, the tool's defaults run and upgrade-tools leaves them. */
  pinsVersions: boolean;
  /** Whether package downloads go through Socket Firewall: on unless sfw's `enabled` is false. */
  socketFirewall: boolean;
};

/** Reads `minimum_release_age` and `tools` into one shape, with the default age where office.yaml gives none. */
export function resolveTools(config: Pick<OfficeConfig, "tools" | "minimum_release_age">): ResolvedTools {
  const entries = config.tools ?? {};
  const general = config.minimum_release_age ?? defaultReleaseAge;
  // SAFETY: each PinnedTool appears exactly once in pinnedTools, the source of this record's keys.
  const runtimes = Object.fromEntries(pinnedTools.map((tool) => [tool, { version: entries[tool]?.version, minimumReleaseAge: entries[tool]?.minimum_release_age ?? general }])) as Record<PinnedTool, Runtime>;

  return { minimumReleaseAge: general, runtimes, pinsVersions: pinnedTools.some((tool) => entries[tool]?.version !== undefined), socketFirewall: entries.sfw?.enabled ?? true };
}
