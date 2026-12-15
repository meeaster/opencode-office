import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { Clock, Config, Effect, FileSystem, Option, Result, Schema, SchemaGetter, Stream } from "effect";
import { Digest } from "effect/crypto";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import type { Lifecycle } from "@office/core/sdk";
import { opencode } from "./handles.ts";
import { PackageError } from "@office/core/sdk";
import { decode, openDecodeOptions, parseJson } from "./decode.ts";
import { homedir } from "node:os";
import { exists, officeFailure, readText, typeAt } from "./files.ts";
import { looseStruct, PluginSource as NativePluginSource } from "./plugin-source.ts";

/** A machine whose desktop app can load panels, with its folders as this machine sees them. */
export type AppMachine = {
  /** What the machine is, for messages. */
  label: string;
  /** The app machine's OpenCode config folder, which holds opencode.json or opencode.jsonc. */
  configDir: string;
  /** The folder holding one folder per installed panel. */
  panelsDir: string;
  /** The file:// URL the app machine's sidecar loads a panel's folder from. */
  url(name: string): string;
};

/** Where the CLI runs, for panels: a reachable app machine, or none. */
export type Location = { kind: "app"; machine: AppMachine } | { kind: "unreachable"; reason: string };

/** What detection reads of the machine the CLI runs on; tests give their own. */
export type Probe = {
  env: Record<string, string | undefined>;
  home: string;
  exists(path: string): Effect.Effect<boolean>;
  read(path: string): Effect.Effect<string, unknown>;
  /** Runs a command and succeeds with its standard output; fails when it fails. */
  run(command: string, args: Array<string>): Effect.Effect<string, { readonly message: string }>;
};

const configDirVariable = "OFFICE_APP_CONFIG_DIR";
const panelsDirVariable = "OFFICE_APP_PANELS_DIR";
const optional = (name: string) => Config.String(name).pipe(Effect.orElseSucceed(() => undefined));
const probeVariables = Effect.all({
  [configDirVariable]: optional(configDirVariable),
  [panelsDirVariable]: optional(panelsDirVariable),
  XDG_CONFIG_HOME: optional("XDG_CONFIG_HOME"),
  XDG_DATA_HOME: optional("XDG_DATA_HOME"),
  home: Config.String("HOME").pipe(Effect.orElseSucceed(homedir)),
});

const systemProbe = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { home, ...env } = yield* probeVariables;

  const run = (command: string, args: Array<string>) => Effect.scoped(Effect.gen(function* () {
    // Windows commands run from a Windows folder, so cmd.exe doesn't warn about a UNC current folder.
    const cwd = (yield* fs.exists("/mnt/c").pipe(Effect.orElseSucceed(() => false))) ? "/mnt/c" : "/";
    const child = yield* spawner.spawn(ChildProcess.make(command, args, { cwd, detached: false, stdin: "ignore", stderr: "ignore" }));
    const [stdout, status] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode], { concurrency: "unbounded" });

    if (Number(status) !== 0) {
      return yield* new PackageError({ message: `Command failed: ${[command, ...args].join(" ")}` });
    }

    return stdout;
  })).pipe(
    Effect.timeoutOrElse({ duration: "15 seconds", orElse: () => Effect.fail(new PackageError({ message: `${command} did not finish within 15 seconds` })) }),
    Effect.catchTag("PlatformError", (error) => Effect.fail(new PackageError({ message: error.message }))),
  );

  return {
    env,
    home,
    exists: (path) => fs.exists(path).pipe(Effect.orElseSucceed(() => false)),
    read: (path) => fs.readFileString(path),
    run,
  } satisfies Probe;
});

/** A local folder's file:// URL, for an app machine that is this one. */
function localMachine(label: string, configDir: string, panelsDir: string): AppMachine {
  return { label, configDir, panelsDir, url: (name) => pathToFileURL(join(panelsDir, name)).href };
}

const isWsl = Effect.fnUntraced(function* (probe: Probe) {
  // WSL_DISTRO_NAME can be empty in agent shells, so the kernel and the interop entry decide.
  if (yield* probe.exists("/proc/sys/fs/binfmt_misc/WSLInterop")) {
    return true;
  }

  return yield* probe.read("/proc/version").pipe(Effect.map((text) => text.toLowerCase().includes("microsoft")), Effect.orElseSucceed(() => false));
});

/** Windows, seen from WSL: the profile and local app data folders, through cmd.exe and wslpath. */
const windows = Effect.fnUntraced(function* (probe: Probe) {
  let printed: string | undefined;
  const failures: Array<string> = [];

  // Windows' folders are often left off WSL's PATH.
  for (const command of ["cmd.exe", "/mnt/c/Windows/System32/cmd.exe"]) {
    const ran = yield* probe.run(command, ["/d", "/c", "echo %USERPROFILE%^|%LOCALAPPDATA%"]).pipe(Effect.result);

    if (Result.isSuccess(ran)) {
      printed = ran.success;

      break;
    }

    failures.push(`${command}: ${ran.failure.message.split("\n")[0]}`);
  }

  if (printed === undefined) {
    return { kind: "unreachable", reason: `this is WSL, but Windows couldn't be asked for its folders (${failures.join("; ")})` } satisfies Location;
  }

  const [profile = "", local = ""] = printed.trim().split("|");

  if (!/^[A-Za-z]:\\/.test(profile) || !/^[A-Za-z]:\\/.test(local)) {
    return { kind: "unreachable", reason: `this is WSL, but Windows answered ${JSON.stringify(printed.trim())} for its profile and app data folders` } satisfies Location;
  }

  const mapped = yield* Effect.forEach([profile, local], (path) => probe.run("wslpath", ["-u", path]).pipe(Effect.map((text) => text.trim())), { concurrency: 1 }).pipe(Effect.result);

  if (Result.isFailure(mapped)) {
    return { kind: "unreachable", reason: `this is WSL, but wslpath couldn't map Windows' folders: ${mapped.failure.message.split("\n")[0]}` } satisfies Location;
  }

  const [profileDir = "", localDir = ""] = mapped.success;
  const panels = `${local}\\office\\gui`;

  return {
    kind: "app",
    machine: {
      label: "Windows",
      configDir: join(profileDir, ".config/opencode"),
      panelsDir: join(localDir, "office/gui"),
      url: (name) => `file:///${encodeURI(`${panels}\\${name}`.replaceAll("\\", "/"))}`,
    },
  } satisfies Location;
});

/** Where the CLI runs, and the app machine it installs panels on; `probe` stands for this machine in tests. */
export const locate = Effect.fn("opencode.locate")(function* (given?: Probe, probeWindows = true) {
  const probe = given ?? (yield* systemProbe);
  const configDir = probe.env[configDirVariable];
  const panelsDir = probe.env[panelsDirVariable];

  if (configDir !== undefined && configDir !== "" && panelsDir !== undefined && panelsDir !== "") {
    return { kind: "app", machine: localMachine(`the app machine ${configDirVariable} and ${panelsDirVariable} stand for`, configDir, panelsDir) } satisfies Location;
  }

  if (yield* isWsl(probe)) {
    return probeWindows ? yield* windows(probe) : { kind: "unreachable", reason: "Windows folders require a machine probe" } satisfies Location;
  }

  const config = probe.env.XDG_CONFIG_HOME || join(probe.home, ".config");
  const data = probe.env.XDG_DATA_HOME || join(probe.home, ".local/share");

  return { kind: "app", machine: localMachine("this machine", join(config, "opencode"), join(data, "office/gui")) } satisfies Location;
});

/** The app machine's config file: opencode.jsonc when there is one, else opencode.json. */
export const configFile = Effect.fn("opencode.configFile")(function* (machine: AppMachine) {
  const jsonc = join(machine.configDir, "opencode.jsonc");

  return (yield* exists(jsonc)) ? jsonc : join(machine.configDir, "opencode.json");
});

type Token = { kind: string; start: number; end: number; text: string };

/** The JSON tokens of a JSONC text, without whitespace and comments; undefined when a string or comment never ends. */
function tokens(text: string): Array<Token> | undefined {
  const found: Array<Token> = [];

  for (let at = 0; at < text.length; ) {
    const char = text.charAt(at);

    if (/\s/.test(char)) {
      at++;
    } else if (text.startsWith("//", at)) {
      const end = text.indexOf("\n", at);

      at = end === -1 ? text.length : end;
    } else if (text.startsWith("/*", at)) {
      const end = text.indexOf("*/", at + 2);

      if (end === -1) {
        return undefined;
      }

      at = end + 2;
    } else if (char === '"') {
      let end = at + 1;

      while (end < text.length && text.charAt(end) !== '"') {
        end += text.charAt(end) === "\\" ? 2 : 1;
      }

      if (end >= text.length) {
        return undefined;
      }

      found.push({ kind: "string", start: at, end: end + 1, text: text.slice(at, end + 1) });
      at = end + 1;
    } else if ("{}[]:,".includes(char)) {
      found.push({ kind: char, start: at, end: at + 1, text: char });
      at++;
    } else {
      const end = /^[^\s{}[\]:,"/]+/.exec(text.slice(at))?.[0].length ?? 1;

      found.push({ kind: "value", start: at, end: at + end, text: text.slice(at, at + end) });
      at += end;
    }
  }

  return found;
}

/** The whitespace that starts the line `at` is on. */
function indentAt(text: string, at: number): string {
  const start = text.lastIndexOf("\n", at - 1) + 1;

  return /^[ \t]*/.exec(text.slice(start))?.[0] ?? "";
}

/** The text `insert` goes after: on its own line when the list's first item is, else after a space. */
function separator(text: string, from: number, first: Token): string {
  return text.slice(from, first.start).includes("\n") ? `\n${indentAt(text, first.start)}` : " ";
}

// Only the field the edit reads, each plugins entry as its source; OpenCode checks the rest. An
// entry is its source, or a [source, options] pair.
const PluginSource = Schema.Union([
  Schema.String,
  Schema.TupleWithRest(Schema.Tuple([Schema.String]), [Schema.Unknown]).pipe(Schema.decodeTo(Schema.String, { decode: SchemaGetter.transform(([source]) => source), encode: SchemaGetter.transform(source => [source] as const) })),
]);

const ConfigDocument = looseStruct({ plugins: Schema.optionalKey(Schema.Array(PluginSource)) });
const Registration = Schema.Struct({ plugins: Schema.Array(NativePluginSource).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed([]))) });

function parseConfig(text: string) {
  let document;

  try {
    document = Bun.JSONC.parse(text);
  } catch (error) {
    return Result.fail([error instanceof Error ? error.message : String(error)]);
  }

  return decode(ConfigDocument, document);
}

/** What adding a plugin to a config's text came to. */
export type ConfigEdit = { kind: "present" } | { kind: "added"; text: string } | { kind: "failed"; reason: string };

/**
 * The config's text with `url` added to its top-level `plugins` (created when missing). Every other
 * character stays, comments and formatting included, and the result must parse to the same
 * configuration with the one entry added, or nothing changes.
 */
export function withPlugin(text: string, url: string): ConfigEdit {
  const before = parseConfig(text);

  if (Result.isFailure(before)) {
    return { kind: "failed", reason: `it doesn't parse as a configuration: ${before.failure.join("; ")}` };
  }

  if ((before.success.plugins ?? []).includes(url)) {
    return { kind: "present" };
  }

  const found = tokens(text);

  if (found === undefined || found[0]?.kind !== "{") {
    return { kind: "failed", reason: "it isn't one JSON object" };
  }

  const entry = JSON.stringify(url);
  let depth = 0;
  let edited: string | undefined;

  for (const [index, token] of found.entries()) {
    if (token.kind === "{" || token.kind === "[") {
      depth++;
    } else if (token.kind === "}" || token.kind === "]") {
      depth--;
    }

    const open = found[index + 2];

    if (depth !== 1 || token.kind !== "string" || token.text !== '"plugins"' || found[index + 1]?.kind !== ":" || open?.kind !== "[") {
      continue;
    }

    // The list's closing bracket, and its last token before it.
    let level = 0;
    let close = index + 2;

    for (; close < found.length; close++) {
      const kind = found[close]?.kind;

      if (kind === "[" || kind === "{") {
        level++;
      } else if ((kind === "]" || kind === "}") && --level === 0) {
        break;
      }
    }

    const first = found[index + 3];
    const last = found[close - 1];

    if (first === undefined || last === undefined || close >= found.length) {
      break;
    }

    if (last === open) {
      edited = `${text.slice(0, open.end)}${entry}${text.slice(open.end)}`;
    } else {
      const gap = separator(text, open.end, first);
      // On a list of one item per line, the entry goes after a comment ending the last item's line.
      const lineEnd = text.indexOf("\n", last.end);
      const at = gap.startsWith("\n") && lineEnd !== -1 && /^[ \t]*(\/\/.*)?$/.test(text.slice(last.end, lineEnd)) ? lineEnd : last.end;

      edited = `${text.slice(0, last.end)}${last.kind === "," ? "" : ","}${text.slice(last.end, at)}${gap}${entry}${text.slice(at)}`;
    }

    break;
  }

  if (edited === undefined && before.success.plugins === undefined) {
    const brace = found[0];
    const firstKey = found[1];

    edited =
      firstKey === undefined || firstKey.kind === "}"
        ? `${text.slice(0, brace.end)} "plugins": [${entry}] ${text.slice(firstKey?.start ?? brace.end)}`
        : `${text.slice(0, brace.end)}${separator(text, brace.end, firstKey)}"plugins": [${entry}],${text.slice(brace.end)}`;
  }

  if (edited === undefined) {
    return { kind: "failed", reason: "its plugins list couldn't be found in the text" };
  }

  const after = parseConfig(edited);
  const expected = { ...before.success, plugins: [...(before.success.plugins ?? []), url] };

  return Result.isSuccess(after) && Bun.deepEquals(after.success, expected) ? { kind: "added", text: edited } : { kind: "failed", reason: "adding the entry would have changed more than the plugins list" };
}

/** Whether the app machine's config lists `url` under `plugins`; undefined when the config can't be read. */
export const isRegistered = Effect.fn("opencode.isRegistered")(function* (machine: AppMachine, url: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* configFile(machine);

  if (!(yield* exists(path))) {
    return false;
  }

  return yield* Effect.gen(function* () {
    if ((yield* fs.stat(path)).type !== "File") {
      return undefined;
    }

    const text = yield* fs.readFileString(path);
    const read = decode(Registration, Bun.JSONC.parse(text), openDecodeOptions);

    return Result.isSuccess(read) ? read.success.plugins.includes(url) : undefined;
  }).pipe(Effect.catchDefect(() => Effect.succeed(undefined)), Effect.orElseSucceed(() => undefined));
});

/**
 * Adds a panel's folder to `plugins` in the app machine's config, creating the file when there is
 * none. Returns one line per change; a refusal starts with FAILED. Messages never quote the file,
 * which can hold credentials.
 */
export const register = Effect.fn("opencode.register")(function* (machine: AppMachine, url: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* configFile(machine);

  if (!(yield* exists(path))) {
    yield* fs.makeDirectory(machine.configDir, { recursive: true });
    yield* fs.writeFileString(path, `${JSON.stringify({ plugins: [url] }, null, 2)}\n`);

    const created: Array<string | { failure: string }> = [`created ${path} with ${url} in plugins`];

    return created;
  }

  const edit = withPlugin(yield* readText(path), url);

  if (edit.kind === "present") {
    return [];
  }

  if (edit.kind === "failed") {
    return [{ failure: `FAILED to add ${url} to plugins in ${path}: ${edit.reason}; add it yourself` }];
  }

  yield* fs.writeFileString(path, edit.text);

  return [`added ${url} to plugins in ${path}`];
}, officeFailure);

/** The record beside an installed bundle: which office installed it, from which folder, and the bundle's hash. */
const PanelRecord = Schema.Struct({ office: Schema.String, dir: Schema.String, package: Schema.String, sha256: Schema.String, installed: Schema.String });

export type PanelRecord = typeof PanelRecord.Type;

/** The record's name in a panel's folder. */
const panelRecordFile = "office-panel.json";

/** The bundle's name in a panel's folder, which its package.json exports. */
const installedBundle = "gui-experimental.cjs";
const panelManifest = (name: string) => `${JSON.stringify({ name: panelId(name), exports: { "./gui-experimental": `./${installedBundle}` } }, null, 2)}\n`;

/** A package's panel, as an office has it. */
export type Panel = { name: string; bundle: string };

/** The app's plugin ID for a package's panel: its generated package.json's name. */
export function panelId(name: string): string {
  return `office-${name}`;
}

const sha256 = (content: Uint8Array) => Digest.Digest.use((digest) => digest.digestHex(Digest.sha256, content)).pipe(Effect.provide(Digest.layerWebCrypto));

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((byte, index) => byte === right[index]);
}

/** A panel's folder on the app machine. */
export function panelDir(machine: AppMachine, name: string): string {
  return join(machine.panelsDir, name);
}

/** The panels installed on the app machine, by package name. */
export const installedPanelNames = Effect.fn("opencode.installedPanelNames")(function* (machine: AppMachine) {
  const fs = yield* FileSystem.FileSystem;

  if (!(yield* exists(machine.panelsDir))) {
    return [];
  }

  return (yield* fs.readDirectoryEntries(machine.panelsDir)).flatMap((entry) => (entry.type === "Directory" ? [entry.name] : []));
}, officeFailure);

/** The record of an installed panel, or undefined when there is none or it can't be read. */
export const readPanelRecord = Effect.fn("opencode.readPanelRecord")(function* (machine: AppMachine, name: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = join(panelDir(machine, name), panelRecordFile);

  return yield* Effect.gen(function* () {
    if ((yield* typeAt(path)) !== "File") {
      return undefined;
    }

    return Result.getOrUndefined(Result.flatMap(parseJson(yield* fs.readFileString(path)), document => decode(PanelRecord, document, openDecodeOptions)));
  }).pipe(Effect.orElseSucceed(() => undefined));
});

/** An installed panel against the office's copy. */
export type PanelState = {
  /** The record of what is installed, when anything is. */
  record: PanelRecord | undefined;
  /** Whether the installed bundle is the office's, byte for byte. */
  current: boolean;
  /** Whether the app machine's config lists the panel's folder; undefined when it can't be read. */
  registered: boolean | undefined;
};

export const panelState = Effect.fn("opencode.panelState")(function* (machine: AppMachine, panel: Panel) {
  const fs = yield* FileSystem.FileSystem;
  const dir = panelDir(machine, panel.name);
  const installed = join(dir, installedBundle);
  const current = (yield* exists(installed)) && (yield* exists(join(dir, "package.json"))) && sameBytes(yield* fs.readFile(installed), yield* fs.readFile(panel.bundle));

  return { record: yield* readPanelRecord(machine, panel.name), current, registered: yield* isRegistered(machine, machine.url(panel.name)) } satisfies PanelState;
}, officeFailure);

/**
 * Installs a package's panel on the app machine for `office`: copies the bundle when it differs from
 * the installed one, writes the generated package.json and the record, and registers the folder.
 * The bundle is renamed into place, so the watching sidecar never loads half a file. Returns one
 * line per change.
 */
export const installPanel = Effect.fn("opencode.installPanel")(function* (machine: AppMachine, office: { name: string; dir: string }, panel: Panel) {
  const fs = yield* FileSystem.FileSystem;
  const dir = panelDir(machine, panel.name);
  const content = yield* fs.readFile(panel.bundle);
  const hash = yield* sha256(content);
  const state = yield* panelState(machine, panel);
  const recorded = state.record?.sha256 === hash && state.record.office === office.name && state.record.dir === office.dir;
  const changes: Array<string> = [];

  if (!state.current || !recorded) {
    const manifest = panelManifest(panel.name);
    const record: PanelRecord = { office: office.name, dir: office.dir, package: panel.name, sha256: hash, installed: new Date(yield* Clock.currentTimeMillis).toISOString() };

    yield* fs.makeDirectory(dir, { recursive: true });
    yield* fs.writeFileString(join(dir, "package.json"), manifest);
    yield* fs.writeFile(join(dir, `.${installedBundle}.new`), content);
    yield* fs.rename(join(dir, `.${installedBundle}.new`), join(dir, installedBundle));
    yield* fs.writeFileString(join(dir, panelRecordFile), `${JSON.stringify(record, null, 2)}\n`);

    const previous = state.record === undefined ? "" : state.record.office === office.name ? "" : `, replacing the copy office ${state.record.office} installed`;

    changes.push(`${state.record === undefined && !state.current ? "installed" : "updated"} panel ${panelId(panel.name)} on ${machine.label} in ${dir}${previous}`);
  }

  return [...changes, ...yield* register(machine, machine.url(panel.name))];
}, officeFailure);

/** How to remove a panel by hand: the install is per machine and other offices may use it. */
export const removalNote = Effect.fn("opencode.removalNote")(function* (machine: AppMachine, name: string) {
  return `panel ${panelId(name)} stays installed on ${machine.label}, since other offices may use it; to remove it, delete ${panelDir(machine, name)} and remove ${machine.url(name)} from plugins in ${yield* configFile(machine)}`;
});

/** Install the published bundles, probing the app machine only when a package has a panel. */
export const installPanels = Effect.fn("opencode.installPanels")(function* ({ office, entries }: Lifecycle<unknown>) {
  const panels = entries(opencode.panels);
  if (!panels.length) {
    return [];
  }
  const where = yield* locate();
  if (where.kind === "unreachable") {
    return [`not installing panels (${panels.map(row => panelId(row.owner)).join(", ")}): ${where.reason}`];
  }
  const lines: Array<string> = [];
  const failures: Array<string> = [];
  for (const row of panels) {
    const installed = yield* Effect.result(installPanel(where.machine, office, { name: row.owner, bundle: join(row.folder, row.value.file) }));
    if (Result.isFailure(installed)) {
      failures.push(`panel ${row.owner}: ${installed.failure.message}`);
      continue;
    }
    for (const change of installed.success) {
      if (typeof change !== "string") {
        failures.push(change.failure);
        continue;
      }
      lines.push(change);
    }
  }
  if (failures.length) {
    return yield* new PackageError({ message: failures.join("; ") });
  }
  return lines;
});

/** Remove just an unmodified, plain URL entry, preserving JSONC comments and unrelated options. */
function withoutPlugin(text: string, url: string) {
  const parsed = Result.try(() => Bun.JSONC.parse(text));
  const document = Result.isSuccess(parsed) ? decode(ConfigDocument, parsed.success) : undefined;
  if (!document || Result.isFailure(document)) {
    return undefined;
  }
  if (!document.success.plugins?.includes(url)) {
    return text;
  }
  const raw = Schema.decodeUnknownOption(Schema.Struct({ plugins: Schema.Array(Schema.Unknown) }))(Result.getOrUndefined(parsed));
  if (Option.isNone(raw)) {
    return undefined;
  }
  const expected = { ...document.success, plugins: raw.value.plugins.filter(item => item !== url) };
  if (expected.plugins.length === raw.value.plugins.length) {
    return undefined;
  }
  const list = tokens(text) ?? [];
  for (const [index, item] of list.entries()) {
    if (item.kind !== "string" || item.text !== JSON.stringify(url)) {
      continue;
    }
    const comma = list[index + 1]?.kind === "," ? list[index + 1] : list[index - 1]?.kind === "," ? list[index - 1] : undefined;
    const edited = [item, ...(comma ? [comma] : [])].sort((a, b) => b.start - a.start)
      .reduce((source, token) => source.slice(0, token.start) + source.slice(token.end), text);
    const after = Result.try(() => Bun.JSONC.parse(edited));
    if (Result.isSuccess(after) && Bun.deepEquals(after.success, expected)) {
      return edited;
    }
  }
  return undefined;
}

export const planPanelWithdrawal = Effect.fn("opencode.planPanelWithdrawal")(function* (office: Lifecycle<unknown>["office"], declared: ReadonlyArray<string>) {
  const where = yield* locate();
  if (where.kind === "unreachable") {
    if (!declared.length) {
      return () => Effect.succeed([`desktop panels not inspected: ${where.reason}`]);
    }
    return yield* new PackageError({ message: `cannot inspect desktop panels: ${where.reason}` });
  }
  const fs = yield* FileSystem.FileSystem;
  const { machine } = where;
  const config = yield* configFile(machine);
  let original: string | undefined;
  let edited: string | undefined;
  const remove: Array<string> = [];
  const notes: Array<string> = [];
  for (const id of declared) {
    const dir = panelDir(machine, id);
    if (!(yield* typeAt(dir))) {
      continue;
    }
    const record = yield* readPanelRecord(machine, id);
    if ((yield* typeAt(dir)) !== "Directory" || !record || record.package !== id) {
      return yield* new PackageError({ message: `cannot withdraw foreign or unrecorded panel ${dir}` });
    }
    if (record.dir !== office.dir || record.office !== office.name) {
      notes.push(`Skipped panel ${id}: last synced by office ${record.office} (${record.dir})`);
    }
  }
  for (const name of yield* installedPanelNames(machine)) {
    const record = yield* readPanelRecord(machine, name);
    if (record?.dir !== office.dir || record.office !== office.name) {
      continue;
    }
    const dir = panelDir(machine, name);
    const manifest = panelManifest(name);
    const files = yield* fs.readDirectory(dir);
    if (record.package !== name || files.length !== 3 || (yield* typeAt(join(dir, "package.json"))) !== "File" ||
        (yield* typeAt(join(dir, installedBundle))) !== "File" || (yield* readText(join(dir, "package.json"))) !== manifest ||
        (yield* sha256(yield* fs.readFile(join(dir, installedBundle)))) !== record.sha256) {
      return yield* new PackageError({ message: `cannot withdraw changed panel ${dir}` });
    }
    if (yield* typeAt(config)) {
      if ((yield* typeAt(config)) !== "File") {
        return yield* new PackageError({ message: `cannot edit redirected panel config ${config}` });
      }
      original ??= yield* readText(config);
      edited = withoutPlugin(edited ?? original, machine.url(name));
      if (edited === undefined) {
        return yield* new PackageError({ message: `cannot remove modified panel registration for ${name} in ${config}` });
      }
    }
    remove.push(dir);
  }
  return () => Effect.gen(function* () {
    if (edited !== undefined && edited !== original) {
      yield* fs.writeFileString(config, edited);
    }
    for (const dir of remove) {
      yield* fs.remove(dir, { recursive: true });
    }
    return notes;
  });
});
