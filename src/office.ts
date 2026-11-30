// Finds an office and reads its office.yaml into a checked shape. Everything else takes the
// value returned here, so office.yaml is validated once, at this boundary, by the schema the
// office plugin shares.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { dirname, join, resolve } from "node:path";

import { Config, Effect, FileSystem, PlatformError, Result, Schema } from "effect";
import { isMap, isNode, isScalar, isSeq, parse, parseDocument, stringify } from "yaml";

import { decode } from "./parse.ts";
import { OfficeConfig, type ResolvedTools, resolveTools, ScalarSetting, type SettingValue } from "./schema.ts";

/** A one-line failure the user sees: the CLI prints `office: <message>` and exits 1. */
export class OfficeError extends Schema.TaggedError<OfficeError>()("OfficeError", { message: Schema.String }) {
  // The migration's, which slice 08 removes: plain code still throws `new OfficeError(message)`, and
  // still prints `String(error)` in places, which read `Error: <message>` before the class was a TaggedError.
  constructor(props: string | { readonly message: string } = "", options?: Schema.MakeOptions) {
    super(typeof props === "string" ? { message: props } : props, options);
  }

  static {
    Object.defineProperty(this.prototype, "name", { value: "Error", writable: true, configurable: true });
  }
}

export type Repository = OfficeConfig["references"][number];

export type PackageEntry = OfficeConfig["packages"][number];

/**
 * The office's OpenCode server, on this machine and optionally managed by office. `url` is the
 * server as the host reaches it, `containerUrl` as Executor and the office's other containers do,
 * and `directory` the office's path as the server sees it, where sessions start.
 */
type OpencodeServer = { url: string; containerUrl: string; directory: string; managed?: { envCommands: Record<string, string>; listenHost?: "0.0.0.0" } };

export type Office = {
  dir: string;
  name: string;
  state: string;
  opencode: OpencodeServer;
  /** The Executor app, by slug, whose `notifications.send` gets the office's own job notifications (`executor.notifications`). */
  notificationsApp?: string;
  /** The commit identity and HTTPS credentials office.yaml sets; undefined leaves git's own config. */
  git: OfficeConfig["git"];
  secrets?: OfficeConfig["secrets"];
  /** The runtimes' versions and every release age, from `tools` (or the keys before it). */
  tools: ResolvedTools;
  /** Whether package downloads go through Socket Firewall: on unless sfw's `enabled` under `tools` is false. */
  socketFirewall: boolean;
  references: Repository[];
  plugins: { name: string; url: string; ref?: string }[];
  packages: PackageEntry[];
};

/** Walks up from `start` to the nearest folder holding office.yaml. */
export const findOffice = Effect.fn("office.findOffice")(function* (start: string) {
  const fs = yield* FileSystem.FileSystem;

  for (let dir = resolve(start); ; dir = dirname(dir)) {
    // Anything that can't be told, such as a file on the way, holds none.
    if (yield* fs.exists(join(dir, "office.yaml")).pipe(Effect.orElseSucceed(() => false))) return dir;

    if (dirname(dir) === dir) return yield* new OfficeError({ message: `no office.yaml in ${resolve(start)} or any folder above it` });
  }
});

// A host server on loopback is reached from containers through Docker's name for the host.
const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);

function opencodeServer(config: OfficeConfig["opencode"], dir: string): OpencodeServer {
  const url = new URL(config.url);
  const containerUrl = new URL(url);

  if (loopback.has(url.hostname)) containerUrl.hostname = "host.docker.internal";

  const server: OpencodeServer = { url: url.origin, containerUrl: containerUrl.origin, directory: dir };

  if (config.managed) server.managed = { envCommands: config.env_commands ?? {}, listenHost: config.listen_host };

  return server;
}

function expandHome(path: string, home: string): string {
  return path === "~" || path.startsWith("~/") ? join(home, path.slice(1)) : path;
}

const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });

/** office.yaml's text with every byte kept, a leading BOM included (`readFileString` drops it), since an edit writes it back. */
const readYamlText = (path: string) => Effect.flatMap(FileSystem.FileSystem, (fs) => Effect.map(fs.readFile(path), (bytes) => utf8.decode(bytes)));

/** `text` parsed as YAML, or the parser's message. */
function parsedYaml(text: string, options?: { stringKeys?: boolean; logLevel?: "warn" | "error" }): Result.Result<unknown, string> {
  try {
    return Result.succeed(parse(text, options));
  } catch (error) {
    return Result.fail(error instanceof Error ? error.message : String(error));
  }
}

const indented = (lines: readonly string[]) => lines.map((line) => `  ${line}`).join("\n");

/** Parse office.yaml once, validating the fields needed by this reader. */
export function readOfficeFields<S extends Schema.ConstraintDecoder<unknown>>(dir: string, schema: S, logLevel: "warn" | "error" = "warn"): Effect.Effect<S["Type"], OfficeError, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const text = yield* readYamlText(join(dir, "office.yaml")).pipe(Effect.mapError((error) => new OfficeError({ message: `office.yaml: ${error.message}` })));
    const document = parsedYaml(text, { stringKeys: true, logLevel });

    if (Result.isFailure(document)) return yield* new OfficeError({ message: `office.yaml: ${document.failure}` });
    const result = decode(schema, document.success);

    if (Result.isFailure(result)) return yield* new OfficeError({ message: `office.yaml is not valid:\n${indented(result.failure)}` });

    return result.success;
  }).pipe(Effect.withSpan("office.readOfficeFields"));
}

export const readConfig = (dir: string) => readOfficeFields(dir, OfficeConfig);

/**
 * Reads the office at `dir`, or builds it from `config` already read. `state` is where its runtime
 * state lives on this machine: office.yaml's optional `state`, else ~/.local/share/office/<name>.
 */
export const loadOffice = Effect.fn("office.loadOffice")(function* (dir: string, config?: OfficeConfig) {
  const read = config ?? (yield* readConfig(dir));
  const home = yield* Config.String("HOME").pipe(Config.withDefault(homedir()), Effect.orDie);

  return officeFrom(dir, read, home);
});

function officeFrom(dir: string, config: OfficeConfig, home: string): Office {
  const tools = resolveTools(config);

  return {
    dir,
    name: config.name,
    state: config.state === undefined ? join(home, ".local/share/office", config.name) : resolve(dir, expandHome(config.state, home)),
    opencode: opencodeServer(config.opencode, dir),
    notificationsApp: config.executor?.notifications,
    git: config.git,
    secrets: config.secrets,
    tools,
    socketFirewall: tools.socketFirewall,
    references: config.references,
    plugins: config.plugins.map((plugin) => ({ name: plugin.name, url: plugin.repo, ref: plugin.ref })),
    packages: config.packages,
  };
}

/**
 * office.yaml's text with `key.field` set, edited as text so every other line, comment and layout
 * stays as written: a new top-level block goes at the end, a new field after the block's last.
 */
function setField(text: string, key: string, field: string, value: string): Result.Result<string, string> {
  const document = parseDocument(text, { keepSourceTokens: true });
  const block = document.get(key, true);
  const line = `${field}: ${stringify(value).trimEnd()}`;

  if (block === undefined) return Result.succeed(`${text}${text === "" || text.endsWith("\n") ? "" : "\n"}${key}:\n  ${line}\n`);

  if (!isMap(block) || block.flow === true || block.items.length === 0) return Result.fail(`office.yaml: set ${key}.${field} by hand; ${key} isn't a block mapping`);

  const existing = block.get(field, true);

  if (isScalar(existing) && existing.range !== undefined && existing.range !== null) {
    return Result.succeed(`${text.slice(0, existing.range[0])}${stringify(value).trimEnd()}${text.slice(existing.range[1])}`);
  }

  const [first] = block.items;
  const last = block.items[block.items.length - 1];
  const start = isNode(first.key) ? first.key.range?.[0] : undefined;
  const end = isNode(last.value) ? last.value.range?.[1] : isNode(last.key) ? last.key.range?.[1] : undefined;

  if (start === undefined || end === undefined) return Result.fail(`office.yaml: set ${key}.${field} by hand`);

  const indent = start - text.lastIndexOf("\n", start - 1) - 1;
  // After the line the last value ends on, so a comment there stays on its own line.
  const newline = text.indexOf("\n", end);
  const at = newline === -1 ? text.length : newline;

  return Result.succeed(`${text.slice(0, at)}\n${" ".repeat(indent)}${line}${text.slice(at)}`);
}

function where(path: (string | number)[]): string {
  return path.join(".");
}

/** `value` as a YAML scalar that reads back the same in a block or flow collection: plain when that is safe, JSON-quoted otherwise. */
function scalarText(value: string | number | boolean): string {
  const plain = stringify(value).trimEnd();

  // A number or true/false is never plain text equal to itself, and its JSON is the same YAML.
  if (plain === value && !/[,[\]{}:#]/.test(plain)) return plain;

  return JSON.stringify(value);
}

/**
 * office.yaml's text with the scalar already at `path` (such as `packages.2.ref`) replaced by
 * `value`, quoted as YAML needs, keeping every other character as written. A block scalar's
 * header comment stays on its line.
 */
export function withScalar(text: string, path: (string | number)[], value: string | number | boolean): string {
  const node = parseDocument(text).getIn(path, true);

  if (!isScalar(node) || node.range === undefined || node.range === null) throw new OfficeError({ message: `office.yaml: set ${where(path)} to ${value} by hand` });
  const [start, end] = node.range;

  if (node.type !== "BLOCK_LITERAL" && node.type !== "BLOCK_FOLDED") return `${text.slice(0, start)}${scalarText(value)}${text.slice(end)}`;

  // A block scalar's range runs from its indicators, through the rest of its header line, to the end of its last line.
  const block = text.slice(start, end);
  const indicators = /^[|>](?:[1-9][+-]?|[+-][1-9]?)?/.exec(block)?.[0];

  if (indicators === undefined) throw new OfficeError({ message: `office.yaml: set ${where(path)} to ${value} by hand` });
  const newline = block.indexOf("\n");
  const header = newline === -1 ? block : block.slice(0, newline).replace(/\r$/, "");
  // The header line's own ending, not the body's last, which can differ; none when the block ends the file unterminated.
  const lineBreak = block.endsWith("\n") ? block.slice(header.length, newline + 1) : "";

  return `${text.slice(0, start)}${scalarText(value)}${header.slice(indicators.length)}${lineBreak}${text.slice(end)}`;
}

/** The edited office.yaml decoded, or why it would not be written. */
function checkedEdit(text: string): Result.Result<OfficeConfig, string> {
  const parsed = parsedYaml(text);

  if (Result.isFailure(parsed)) return Result.fail(`office.yaml would not parse: ${parsed.failure}`);
  return Result.mapError(decode(OfficeConfig, parsed.success), (lines) => `office.yaml would not be valid:\n${indented(lines)}`);
}

function decodeConfig(text: string) {
  const parsed = parsedYaml(text);

  if (Result.isFailure(parsed)) throw new OfficeError({ message: `office.yaml would not parse: ${parsed.failure}` });

  return parsed.success;
}

/** A path inside a package's settings: keys and list positions, at least one. */
const isSettingPath = Schema.is(Schema.Array(Schema.Union([Schema.NonEmptyString, Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))])).check(Schema.isMinLength(1)));

const isScalarSetting = Schema.is(ScalarSetting);

/** `root` with `value` at `path`, copying each collection on the way so an aliased one elsewhere keeps its value. */
function withDecoded(root: unknown, path: readonly (string | number)[], value: unknown): unknown {
  if (path.length === 0) return value;
  const [part, ...rest] = path;

  if (Array.isArray(root)) return root.map((item: unknown, index) => index === part ? withDecoded(item, rest, value) : item);

  if (root === null || typeof root !== "object") throw new OfficeError({ message: `office.yaml: no setting at ${where([...path])}` });

  return { ...root, [part]: withDecoded(Reflect.get(root, part), rest, value) };
}

/**
 * Replaces the scalar already at `path` in package `name`'s own settings entry, keeping every
 * other character of office.yaml. Nothing is written when the path leads outside that entry's
 * settings or to no scalar, when the edited document would read back as more than that one
 * value changed (an anchor shared through an alias, say), or when office.yaml's schema or
 * `validate` (the package's settings schema, given the edited entry) rejects the result. Returns
 * the settings `validate` gave.
 */
export function replacePackageSetting(dir: string, name: string, path: readonly (string | number)[], value: string | number | boolean, validate: (entry: PackageEntry) => Result.Result<Record<string, SettingValue>, string[]>): Record<string, SettingValue> {
  const at = `packages.${name}.settings${path.map(part => `.${part}`).join("")}`;

  // A package's code calls this: its arguments are checked here, not trusted to their types.
  if (!isSettingPath(path)) throw new OfficeError({ message: `${at}: a setting path is one or more keys and list positions` });

  if (!isScalarSetting(value)) throw new OfficeError({ message: `${at}: the new value must be text, a number or true/false` });
  const file = join(dir, "office.yaml");
  const text = readFileSync(file, "utf8");
  const packages = parseDocument(text).get("packages", true);
  const index = isSeq(packages) ? packages.items.findIndex(item => isMap(item) && item.get("name") === name) : -1;

  if (index === -1) throw new OfficeError({ message: `${at}: office.yaml has no entry for package ${name}` });
  const target = ["packages", index, "settings", ...path];

  if (!isScalar(parseDocument(text).getIn(target, true))) throw new OfficeError({ message: `${at}: office.yaml has no setting there to replace` });
  const candidate = withScalar(text, target, value);
  const decoded = decodeConfig(candidate);

  if (!isDeepStrictEqual(decoded, withDecoded(decodeConfig(text), target, value))) throw new OfficeError({ message: `${at}: office.yaml would change more than that setting (is its value shared through an anchor?); edit it by hand` });
  const document = decode(OfficeConfig, decoded);

  if (Result.isFailure(document)) throw new OfficeError({ message: `office.yaml would not be valid:\n${indented(document.failure)}` });
  const entry = document.success.packages.find(item => item.name === name);
  const settings = entry === undefined ? Result.fail([`office.yaml has no entry for package ${name}`]) : validate(entry);

  if (Result.isFailure(settings)) throw new OfficeError({ message: `${at}: the package's settings would not be valid:\n${indented(settings.failure)}` });
  writeFileSync(`${file}.new`, candidate);
  renameSync(`${file}.new`, file);

  return settings.success;
}

/**
 * Sets fields in office.yaml (`[key, field]` → value), keeping every other line as written, and
 * returns the office re-read. A change that doesn't parse or that the schema rejects is never written.
 */
export const updateConfig = Effect.fn("office.updateConfig")(function* (office: Office, values: [[string, string], string][]) {
  const fs = yield* FileSystem.FileSystem;
  const path = join(office.dir, "office.yaml");
  let text = yield* readYamlText(path);

  for (const [[key, field], value] of values) {
    const edited = setField(text, key, field, value);

    if (Result.isFailure(edited)) return yield* new OfficeError({ message: edited.failure });
    text = edited.success;
  }

  const checked = checkedEdit(text);

  if (Result.isFailure(checked)) return yield* new OfficeError({ message: checked.failure });
  yield* fs.writeFileString(`${path}.new`, text);
  yield* fs.rename(`${path}.new`, path);

  return yield* loadOffice(office.dir);
}, Effect.catchIf(PlatformError.isPlatformError, (error) => Effect.fail(new OfficeError({ message: error.message }))));

/** The office named by --office, or the one the current folder is in. */
export const currentOffice = Effect.fn("office.currentOffice")(function* (flags: { office?: string }) {
  return yield* loadOffice(yield* findOffice(flags.office ?? process.cwd()));
});

/**
 * The office's one Executor key, `EXECUTOR_TOKEN` and `EXECUTOR_ORGANIZATION`, which OpenCode, `office
 * apps deploy` and the office's own services use.
 */
export function executorEnvFile(office: Office): string {
  return join(office.state, "office-executor.env");
}

/** Reads KEY=value lines from a state file such as secrets.env; missing file → empty. */
export function readEnvFile(path: string): Record<string, string> {
  if (!existsSync(path)) return {};

  return Object.fromEntries(
    readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => line.includes("=") && !line.startsWith("#"))
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );
}
