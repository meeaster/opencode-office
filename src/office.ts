// Finds an office and reads its office.yaml into a checked shape. Everything else takes the
// value returned here, so office.yaml is validated once, at this boundary, by the schema the
// office plugin shares.
import { isDeepStrictEqual } from "node:util";
import { dirname, join, resolve } from "node:path";

import { Effect, FileSystem, PlatformError, Result, Schema } from "effect";
import { isMap, isNode, isScalar, isSeq, parse, parseDocument, stringify } from "yaml";

import { home as homeFolder } from "./lib/env.ts";
import { OfficeError } from "./office-error.ts";
import { decode } from "./parse.ts";
import { OfficeConfig, resolveTools, ScalarSetting } from "./schema.ts";
import type { ResolvedTools, SettingValue } from "./schema.ts";

export { OfficeError };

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
  /** The commit identity and HTTPS credentials office.yaml sets; undefined leaves git's own config. */
  git: OfficeConfig["git"];
  secrets?: OfficeConfig["secrets"];
  /** The runtimes' versions and every release age, from `tools` (or the keys before it). */
  tools: ResolvedTools;
  /** Whether package downloads go through Socket Firewall: on unless sfw's `enabled` under `tools` is false. */
  socketFirewall: boolean;
  plugins: Array<{ name: string; url: string; ref?: string }>;
  packages: Array<PackageEntry>;
};

/** Walks up from `start` to the nearest folder holding office.yaml. */
export const findOffice = Effect.fn("office.findOffice")(function* (start: string) {
  const fs = yield* FileSystem.FileSystem;

  for (let dir = resolve(start); ; dir = dirname(dir)) {
    // Anything that can't be told, such as a file on the way, holds none.
    if (yield* fs.exists(join(dir, "office.yaml")).pipe(Effect.orElseSucceed(() => false))) {
      return dir;
    }

    if (dirname(dir) === dir) {
      return yield* new OfficeError({ message: `no office.yaml in ${resolve(start)} or any folder above it` });
    }
  }
});

// A host server on loopback is reached from containers through Docker's name for the host.
const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);

function opencodeServer(config: OfficeConfig["opencode"], dir: string): OpencodeServer {
  const url = new URL(config.url);
  const containerUrl = new URL(url);

  if (loopback.has(url.hostname)) {
    containerUrl.hostname = "host.docker.internal";
  }

  const server: OpencodeServer = { url: url.origin, containerUrl: containerUrl.origin, directory: dir };

  if (config.managed) {
    server.managed = { envCommands: config.env_commands ?? {}, listenHost: config.listen_host };
  }

  return server;
}

function expandHome(path: string, home: string): string {
  return path === "~" || path.startsWith("~/") ? join(home, path.slice(1)) : path;
}

const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });

/** A file's text with every byte kept, a leading BOM included (`readFileString` drops it), as office.yaml's edits write it back. */
const readText = (path: string) => Effect.flatMap(FileSystem.FileSystem, (fs) => Effect.map(fs.readFile(path), (bytes) => utf8.decode(bytes)));

/** `text` parsed as YAML, or the parser's message. */
function parsedYaml(text: string, options?: { stringKeys?: boolean; logLevel?: "warn" | "error" }): Result.Result<unknown, string> {
  try {
    return Result.succeed(parse(text, options));
  } catch (error) {
    return Result.fail(error instanceof Error ? error.message : String(error));
  }
}

const indented = (lines: ReadonlyArray<string>) => lines.map((line) => `  ${line}`).join("\n");

/** Parse office.yaml once, validating the fields needed by this reader. */
export function readOfficeFields<S extends Schema.ConstraintDecoder<unknown>>(dir: string, schema: S, logLevel: "warn" | "error" = "warn"): Effect.Effect<S["Type"], OfficeError, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const text = yield* readText(join(dir, "office.yaml")).pipe(Effect.mapError((error) => new OfficeError({ message: `office.yaml: ${error.message}` })));
    const document = parsedYaml(text, { stringKeys: true, logLevel });

    if (Result.isFailure(document)) {
      return yield* new OfficeError({ message: `office.yaml: ${document.failure}` });
    }
    const result = decode(schema, document.success);

    if (Result.isFailure(result)) {
      return yield* new OfficeError({ message: `office.yaml is not valid:\n${indented(result.failure)}` });
    }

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
  const home = yield* homeFolder;

  return officeFrom(dir, read, home);
});

function officeFrom(dir: string, config: OfficeConfig, home: string): Office {
  const tools = resolveTools(config);

  return {
    dir,
    name: config.name,
    state: config.state === undefined ? join(home, ".local/share/office", config.name) : resolve(dir, expandHome(config.state, home)),
    opencode: opencodeServer(config.opencode, dir),
    git: config.git,
    secrets: config.secrets,
    tools,
    socketFirewall: tools.socketFirewall,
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

  if (block === undefined) {
    return Result.succeed(`${text}${text === "" || text.endsWith("\n") ? "" : "\n"}${key}:\n  ${line}\n`);
  }

  if (!isMap(block) || block.flow === true || block.items.length === 0) {
    return Result.fail(`office.yaml: set ${key}.${field} by hand; ${key} isn't a block mapping`);
  }

  const existing = block.get(field, true);

  if (isScalar(existing) && existing.range !== undefined && existing.range !== null) {
    return Result.succeed(`${text.slice(0, existing.range[0])}${stringify(value).trimEnd()}${text.slice(existing.range[1])}`);
  }

  const [first] = block.items;
  const last = block.items.at(-1);
  const start = isNode(first.key) ? first.key.range?.[0] : undefined;
  const end = last === undefined ? undefined : isNode(last.value) ? last.value.range?.[1] : isNode(last.key) ? last.key.range?.[1] : undefined;

  if (start === undefined || end === undefined) {
    return Result.fail(`office.yaml: set ${key}.${field} by hand`);
  }

  const indent = start - text.lastIndexOf("\n", start - 1) - 1;
  // After the line the last value ends on, so a comment there stays on its own line.
  const newline = text.indexOf("\n", end);
  const at = newline === -1 ? text.length : newline;

  return Result.succeed(`${text.slice(0, at)}\n${" ".repeat(indent)}${line}${text.slice(at)}`);
}

function where(path: Array<string | number>): string {
  return path.join(".");
}

/** `value` as a YAML scalar that reads back the same in a block or flow collection: plain when that is safe, JSON-quoted otherwise. */
function scalarText(value: string | number | boolean): string {
  const plain = stringify(value).trimEnd();

  // A number or true/false is never plain text equal to itself, and its JSON is the same YAML.
  if (plain === value && !/[,[\]{}:#]/.test(plain)) {
    return plain;
  }

  return JSON.stringify(value);
}

/**
 * office.yaml's text with the scalar already at `path` (such as `packages.2.ref`) replaced by
 * `value`, quoted as YAML needs, keeping every other character as written. A block scalar's
 * header comment stays on its line.
 */
export function withScalar(text: string, path: Array<string | number>, value: string | number | boolean): Result.Result<string, string> {
  const node = parseDocument(text).getIn(path, true);
  const byHand = Result.fail(`office.yaml: set ${where(path)} to ${value} by hand`);

  if (!isScalar(node) || node.range === undefined || node.range === null) {
    return byHand;
  }
  const [start, end] = node.range;

  if (node.type !== "BLOCK_LITERAL" && node.type !== "BLOCK_FOLDED") {
    return Result.succeed(`${text.slice(0, start)}${scalarText(value)}${text.slice(end)}`);
  }

  // A block scalar's range runs from its indicators, through the rest of its header line, to the end of its last line.
  const block = text.slice(start, end);
  const indicators = /^[|>](?:[1-9][+-]?|[+-][1-9]?)?/.exec(block)?.[0];

  if (indicators === undefined) {
    return byHand;
  }
  const newline = block.indexOf("\n");
  const header = newline === -1 ? block : block.slice(0, newline).replace(/\r$/, "");
  // The header line's own ending, not the body's last, which can differ; none when the block ends the file unterminated.
  const lineBreak = block.endsWith("\n") ? block.slice(header.length, newline + 1) : "";

  return Result.succeed(`${text.slice(0, start)}${scalarText(value)}${header.slice(indicators.length)}${lineBreak}${text.slice(end)}`);
}

/** The edited office.yaml decoded, or why it would not be written. */
function checkedEdit(text: string): Result.Result<OfficeConfig, string> {
  const parsed = parsedYaml(text);

  if (Result.isFailure(parsed)) {
    return Result.fail(`office.yaml would not parse: ${parsed.failure}`);
  }
  return Result.mapError(decode(OfficeConfig, parsed.success), (lines) => `office.yaml would not be valid:\n${indented(lines)}`);
}

/** A path inside a package's settings: keys and list positions, at least one. */
const isSettingPath = Schema.is(Schema.Array(Schema.Union([Schema.NonEmptyString, Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))])).check(Schema.isMinLength(1)));

const isScalarSetting = Schema.is(ScalarSetting);

const isMapping = Schema.is(Schema.Record(Schema.String, Schema.Unknown));

/** `root` with `value` at `path`, copying each collection on the way so an aliased one elsewhere keeps its value. */
function withDecoded(root: unknown, path: ReadonlyArray<string | number>, value: unknown): Result.Result<unknown, string> {
  if (path.length === 0) {
    return Result.succeed(value);
  }
  const [part, ...rest] = path;

  if (Array.isArray(root)) {
    return Result.all(root.map((item: unknown, index) => index === part ? withDecoded(item, rest, value) : Result.succeed(item)));
  }

  if (!isMapping(root)) {
    return Result.fail(`office.yaml: no setting at ${where([...path])}`);
  }

  return Result.map(withDecoded(root[String(part)], rest, value), (changed) => ({ ...root, [part]: changed }));
}

/** office.yaml's text with the scalar at `path` in package `name`'s settings replaced, and the settings `validate` gave, or why nothing may be written. */
function replacedSetting(text: string, name: string, path: ReadonlyArray<string | number>, value: string | number | boolean, validate: (entry: PackageEntry) => Result.Result<Record<string, SettingValue>, Array<string>>): Result.Result<{ text: string; settings: Record<string, SettingValue> }, string> {
  const at = `packages.${name}.settings${path.map(part => `.${part}`).join("")}`;

  // A package's code calls this: its arguments are checked here, not trusted to their types.
  if (!isSettingPath(path)) {
    return Result.fail(`${at}: a setting path is one or more keys and list positions`);
  }

  if (!isScalarSetting(value)) {
    return Result.fail(`${at}: the new value must be text, a number or true/false`);
  }
  const packages = parseDocument(text).get("packages", true);
  const index = isSeq(packages) ? packages.items.findIndex(item => isMap(item) && item.get("name") === name) : -1;

  if (index === -1) {
    return Result.fail(`${at}: office.yaml has no entry for package ${name}`);
  }
  const target = ["packages", index, "settings", ...path];

  if (!isScalar(parseDocument(text).getIn(target, true))) {
    return Result.fail(`${at}: office.yaml has no setting there to replace`);
  }
  const before = parsedYaml(text);
  const candidate = withScalar(text, target, value);

  if (Result.isFailure(candidate)) {
    return Result.fail(candidate.failure);
  }
  const expected = Result.isSuccess(before) ? withDecoded(before.success, target, value) : Result.succeed(undefined);

  if (Result.isFailure(expected)) {
    return Result.fail(expected.failure);
  }
  const decoded = parsedYaml(candidate.success);

  if (Result.isFailure(decoded)) {
    return Result.fail(`office.yaml would not parse: ${decoded.failure}`);
  }

  if (Result.isFailure(before)) {
    return Result.fail(`office.yaml would not parse: ${before.failure}`);
  }

  if (!isDeepStrictEqual(decoded.success, expected.success)) {
    return Result.fail(`${at}: office.yaml would change more than that setting (is its value shared through an anchor?); edit it by hand`);
  }
  const document = decode(OfficeConfig, decoded.success);

  if (Result.isFailure(document)) {
    return Result.fail(`office.yaml would not be valid:\n${indented(document.failure)}`);
  }
  const entry = document.success.packages.find(item => item.name === name);
  const settings = entry === undefined ? Result.fail([`office.yaml has no entry for package ${name}`]) : validate(entry);

  if (Result.isFailure(settings)) {
    return Result.fail(`${at}: the package's settings would not be valid:\n${indented(settings.failure)}`);
  }

  return Result.succeed({ text: candidate.success, settings: settings.success });
}

/**
 * Replaces the scalar already at `path` in package `name`'s own settings entry, keeping every
 * other character of office.yaml. Nothing is written when the path leads outside that entry's
 * settings or to no scalar, when the edited document would read back as more than that one
 * value changed (an anchor shared through an alias, say), or when office.yaml's schema or
 * `validate` (the package's settings schema, given the edited entry) rejects the result. Returns
 * the settings `validate` gave.
 */
export const replacePackageSetting = Effect.fn("office.replacePackageSetting")(function* (dir: string, name: string, path: ReadonlyArray<string | number>, value: string | number | boolean, validate: (entry: PackageEntry) => Result.Result<Record<string, SettingValue>, Array<string>>) {
  const fs = yield* FileSystem.FileSystem;
  const file = join(dir, "office.yaml");
  const replaced = replacedSetting(yield* readText(file), name, path, value, validate);

  if (Result.isFailure(replaced)) {
    return yield* new OfficeError({ message: replaced.failure });
  }
  yield* fs.writeFileString(`${file}.new`, replaced.success.text);
  yield* fs.rename(`${file}.new`, file);

  return replaced.success.settings;
}, Effect.catchIf(PlatformError.isPlatformError, (error) => Effect.fail(new OfficeError({ message: error.message }))));

/**
 * Sets fields in office.yaml (`[key, field]` → value), keeping every other line as written, and
 * returns the office re-read. A change that doesn't parse or that the schema rejects is never written.
 */
export const updateConfig = Effect.fn("office.updateConfig")(function* (office: Office, values: Array<[[string, string], string]>) {
  const fs = yield* FileSystem.FileSystem;
  const path = join(office.dir, "office.yaml");
  let text = yield* readText(path);

  for (const [[key, field], value] of values) {
    const edited = setField(text, key, field, value);

    if (Result.isFailure(edited)) {
      return yield* new OfficeError({ message: edited.failure });
    }
    text = edited.success;
  }

  const checked = checkedEdit(text);

  if (Result.isFailure(checked)) {
    return yield* new OfficeError({ message: checked.failure });
  }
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

/** Package `name`'s own folder on this machine, which only its own functions and commands get. */
export function machineData(office: Pick<Office, "state">, name: string): string {
  return join(office.state, "data", name);
}

/** Reads KEY=value lines from a state file such as secrets.env; a missing file, or one that can't be told, is empty. */
export const readEnvFile = Effect.fn("office.readEnvFile")(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;

  if (!(yield* fs.exists(path).pipe(Effect.orElseSucceed(() => false)))) {
    return {};
  }

  return Object.fromEntries(
    (yield* readText(path))
      .split("\n")
      .filter((line) => line.includes("=") && !line.startsWith("#"))
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );
}, Effect.catchIf(PlatformError.isPlatformError, (error) => Effect.fail(new OfficeError({ message: error.message }))));
