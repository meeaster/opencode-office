// What OpenCode sessions in an office load from outside it: the global config folder, the
// compatibility skill folders in the home, the system config folder and the folders above the office,
// as OpenCode discovers them. `office check` lists these for information only.
import { basename, dirname, join, relative, sep } from "node:path";

import { Effect, FileSystem, Result, Schema, SchemaGetter } from "effect";

import type { Office } from "../../office.ts";
import { home as homeFolder, opencodeConfigDir, path as searchPath, programData, xdgConfigHome } from "../../lib/env.ts";
import { decode, parseJson } from "../../parse.ts";
import { looseStruct } from "../../schema.ts";
import { exists } from "../../lib/files.ts";
import { PluginSource } from "../../../packages/opencode/plugin-source.ts";

type OutsideKind = "config" | "instructions" | "skill" | "plugin" | "agent" | "command" | "MCP server";

/** Printing order: what applies everywhere first, then each kind of item. */
const outsideKinds: Array<OutsideKind> = ["config", "instructions", "skill", "plugin", "agent", "command", "MCP server"];

export type OutsideItem = {
  kind: OutsideKind;
  name: string;
  /** Where OpenCode reads it, on this machine. */
  path: string;
  /** The link's target, when `path` is a symbolic link. */
  target?: string;
  /** For a skill the server loaded from elsewhere, the folder or file that won. */
  shadowedBy?: string;
  notes: Array<string>;
};

/** The folders a session reads outside the office, as paths on this machine. */
export type Places = {
  /** Which home this is, for the reader: "the host's home (<path>)". */
  label: string;
  /** The session's home, on this machine. */
  home: string;
  /** OpenCode's global config folder. */
  configDir: string;
  /** The system config folder, when this machine can read the session's. */
  systemDir?: string;
  /** Folders above the office that OpenCode's upward walk reaches; `instructions` when it reads their AGENTS.md too. */
  ancestors: Array<{ dir: string; instructions: boolean }>;
  /** A path as the session's server reports it, on this machine; undefined when this machine can't read it. */
  fromSession: (path: string) => string | undefined;
};

function contains(parent: string, child: string): boolean {
  const path = relative(parent, child);

  return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !path.startsWith(sep));
}

/** Each folder above `dir` up to the filesystem root, nearest first. */
function above(dir: string): Array<string> {
  const folders: Array<string> = [];

  for (let current = dirname(dir); ; current = dirname(current)) {
    folders.push(current);

    if (dirname(current) === current) {
      break;
    }
  }

  return folders;
}

/** OpenCode's system config folder on this platform. */
function systemDirectory(env: Environment): string {
  if (process.platform === "darwin") {
    return "/Library/Application Support/opencode";
  }

  if (process.platform === "win32") {
    return join(env.ProgramData || String.raw`C:\ProgramData`, "opencode");
  }

  return "/etc/opencode";
}

/** The variables that choose a session's folders. */
export type Environment = { OPENCODE_CONFIG_DIR?: string; XDG_CONFIG_HOME?: string; ProgramData?: string };

const sessionVariables = Effect.all({
  env: Effect.all({ OPENCODE_CONFIG_DIR: opencodeConfigDir, XDG_CONFIG_HOME: xdgConfigHome, ProgramData: programData }),
  home: homeFolder,
});

/**
 * Where a session finds its home: this process's home and the config folder OpenCode would pick
 * from XDG_CONFIG_HOME and OPENCODE_CONFIG_DIR; `env` and `home` stand for this process's in tests.
 */
export const sessionPlaces = Effect.fn("opencode.sessionPlaces")(function* (office: Pick<Office, "dir">, given?: Environment, givenHome?: string) {
  const read = given !== undefined && givenHome !== undefined ? { env: given, home: givenHome } : yield* sessionVariables;
  const env = given ?? read.env;
  const home = givenHome ?? read.home;
  const configDir = env.OPENCODE_CONFIG_DIR || join(env.XDG_CONFIG_HOME || join(home, ".config"), "opencode");
  const inHome = contains(home, office.dir);

  return {
    label: `the host's home (${home})`,
    home,
    configDir,
    systemDir: systemDirectory(env),
    // Config folders are found up to the root; AGENTS.md files up to the home, or not at all outside it.
    ancestors: above(office.dir).map((dir) => ({ dir, instructions: inHome && contains(home, dir) })),
    fromSession: (path) => path,
  } satisfies Places;
});

/**
 * A line for an office whose `packages` don't select the `claude` package while a `claude` is on `path`
 * (this process's `PATH` unless given): its Claude Code sessions get none of the office's
 * instructions. Nothing otherwise.
 */
export const claudeNote = Effect.fn("opencode.claudeNote")(function* (packages: ReadonlyArray<{ readonly name: string }>, given?: string) {
  if (packages.some((entry) => entry.name === "claude")) {
    return undefined;
  }

  const fs = yield* FileSystem.FileSystem;
  const path = given ?? (yield* searchPath);

  for (const dir of path.split(":")) {
    const candidate = join(dir || ".", "claude");
    const info = yield* fs.stat(candidate).pipe(Effect.orElseSucceed(() => undefined));

    if (info?.type === "File" && (info.mode & 0o111) !== 0) {
      return `Claude Code is on PATH (${candidate}), and Claude Code sessions here get none of the office's instructions; \`yield* Claude()\` in office.ts brings them`;
    }
  }

  return undefined;
});

// Backup, trash and editor leftovers: not meant to load, so not listed.
// Matched as a whole name or a trailing suffix, so a skill such as backup-restore still counts.
const leftover = /^(backups?|bak|trash)$|[-_.](backups?|bak|trash)([-_.]?\d*)$|\.(bak|old|orig)$|~$/i;

function ignored(name: string): boolean {
  return name.startsWith(".") || name === "node_modules" || name === "__pycache__" || leftover.test(name);
}

type Entry = { name: string; path: string; type: "file" | "dir" | "other" };

const entryTypes: Partial<Record<FileSystem.File.Type, Entry["type"]>> = { Directory: "dir", File: "file" };

/** A folder's entries, following symbolic links; none when it can't be read. */
const entries = Effect.fnUntraced(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const names = yield* fs.readDirectory(dir).pipe(Effect.map((found) => found.toSorted()), Effect.orElseSucceed((): Array<string> => []));

  return yield* Effect.forEach(names, (name) => {
    const path = join(dir, name);

    return fs.stat(path).pipe(
      Effect.map((info): Entry => ({ name, path, type: entryTypes[info.type] ?? "other" })),
      Effect.orElseSucceed((): Entry => ({ name, path, type: "other" })),
    );
  }, { concurrency: 1 });
});

const linkTarget = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;

  return yield* fs.lstat(path).pipe(
    Effect.flatMap((info) => info.type === "SymbolicLink" ? fs.readLink(path) : Effect.succeed(undefined)),
    Effect.orElseSucceed(() => undefined),
  );
});

const item = Effect.fnUntraced(function* (kind: OutsideKind, name: string, path: string, notes: Array<string> = []) {
  const target = yield* linkTarget(path);

  const found: OutsideItem = { kind, name, path, notes };

  if (target !== undefined) {
    found.target = target;
  }

  return found;
});

/** Skills in one source folder, as OpenCode finds them: SKILL.md folders up to six levels down, and Markdown files at the top. */
const skills = Effect.fnUntraced(function* (root: string) {
  const found: Array<OutsideItem> = [];
  const queue = [{ dir: root, depth: 0 }];

  for (const { dir, depth } of queue) {
    const children = (yield* entries(dir)).filter((entry) => !ignored(entry.name));

    if (children.some((entry) => entry.type === "file" && entry.name === "SKILL.md")) {
      found.push(yield* item("skill", dir.slice(dirname(dir).length + 1), dir));

      continue;
    }

    if (depth === 0) {
      for (const entry of children) {
        if (entry.type === "file" && entry.name.endsWith(".md")) {
          found.push(yield* item("skill", entry.name.slice(0, -3), entry.path));
        }
      }
    }

    // A folder without a SKILL.md isn't a skill; OpenCode looks inside it for grouped ones.
    if (depth < 6) {
      queue.push(...children.filter((entry) => entry.type === "dir").map((entry) => ({ dir: entry.path, depth: depth + 1 })));
    }
  }

  return found;
});

/** Markdown files below `dir` (all levels, or only the top), named by their path without `.md`. */
function markdown(kind: OutsideKind, dir: string, nested: boolean, prefix = "", depth = 0): Effect.Effect<Array<OutsideItem>, never, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const found: Array<OutsideItem> = [];

    for (const entry of yield* entries(dir)) {
      if (ignored(entry.name)) {
        continue;
      }

      if (entry.type === "file" && entry.name.endsWith(".md")) {
        found.push(yield* item(kind, `${prefix}${entry.name.slice(0, -3)}`, entry.path));
      } else if (entry.type === "dir" && nested && depth < 10) {
        found.push(...yield* markdown(kind, entry.path, nested, `${prefix}${entry.name}/`, depth + 1));
      }
    }

    return found;
  });
}

/** `from` read as `to` through `read`: the listing never writes a config back. */
function readAs<From extends Schema.Top, To extends Schema.Top>(from: From, to: To, read: (value: From["Type"]) => To["Encoded"]) {
  return from.pipe(Schema.decodeTo(to, { decode: SchemaGetter.transform(read), encode: SchemaGetter.forbidden(() => "an outside config is only read") }));
}

// Only the names the listing reads; OpenCode checks the rest, and nothing else is printed. An
// entry that isn't what OpenCode reads names nothing.
const Names = Schema.Array(Schema.String);

// A plugin entry: a package or path, { package, options }, or V1's [package, options].
const PluginName = readAs(PluginSource, Names, name => [name]).pipe(Schema.catchDecoding(() => Effect.succeedSome([])));

// A server has a type, a command or a url; V1 puts servers directly under `mcp`, V2 under `mcp.servers`.
const Server = Schema.Union([looseStruct({ type: Schema.String }), looseStruct({ command: Schema.Array(Schema.String) }), looseStruct({ url: Schema.String })]);

const McpEntry = Schema.Struct({ server: Schema.Boolean, names: Names });

const McpEntryRead = Schema.Union([
  readAs(Server, McpEntry, () => ({ server: true, names: [] })),
  readAs(Schema.Record(Schema.String, Schema.Unknown), McpEntry, entry => ({ server: false, names: Object.keys(entry) })),
]).pipe(Schema.catchDecoding(() => Effect.succeedSome({ server: false, names: [] })));

const ConfigDocument = looseStruct({
  plugin: Schema.Array(PluginName).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed([]))),
  plugins: Schema.Array(PluginName).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed([]))),
  mcp: Schema.Record(Schema.String, McpEntryRead).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed({}))),
});

/** The config file, and the plugins and MCP servers it names. Only names are read from it: it can hold credentials. */
const configFile = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* item("config", path.slice(dirname(path).length + 1), path);
  const text = yield* fs.readFileString(path).pipe(Effect.orElseSucceed(() => undefined));
  const invalid = [{ ...file, notes: ["isn't valid JSON, so its plugins and MCP servers aren't listed"] }];
  if (text === undefined) {
    return invalid;
  }
  const document = Result.try(() => decode(ConfigDocument, Bun.JSONC.parse(text)));

  if (Result.isFailure(document)) {
    return invalid;
  }
  const read = document.success;

  if (Result.isFailure(read)) {
    return [{ ...file, notes: ["doesn't have the shape OpenCode reads, so its plugins and MCP servers aren't listed"] }];
  }

  // Removals and wildcards switch plugins off or on; they add none.
  const plugins = [...read.success.plugin, ...read.success.plugins].flat().flatMap((name) => (name.startsWith("-") || name.includes("*") ? [] : [{ kind: "plugin" as const, name, path, notes: ["listed in its plugins"] }]));

  const servers = Object.entries(read.success.mcp).flatMap(([name, entry]) => {
    if (entry.server) {
      return [name];
    }

    if (name === "servers") {
      return entry.names;
    }

    // `timeout`, and V1 entries with only `enabled`, which OpenCode drops.
    return [];
  });

  return [file, ...plugins, ...servers.map((name) => ({ kind: "MCP server" as const, name, path, notes: [] }))] satisfies Array<OutsideItem>;
});

/** Plugins OpenCode discovers in a config folder's plugin/ and plugins/: .ts and .js files and folders. */
const pluginFolder = Effect.fnUntraced(function* (dir: string) {
  const found: Array<OutsideItem> = [];

  for (const name of ["plugin", "plugins"]) {
    for (const entry of yield* entries(join(dir, name))) {
      if (ignored(entry.name)) {
        continue;
      }

      if (entry.type === "dir") {
        found.push(yield* item("plugin", entry.name, entry.path));
      } else if (entry.type === "file" && /\.(ts|js)$/.test(entry.name)) {
        found.push(yield* item("plugin", entry.name.replace(/\.(ts|js)$/, ""), entry.path));
      }
    }
  }

  return found;
});

/** What a config folder (global, system, or a .opencode/ above the office) contributes. */
const configFolder = Effect.fnUntraced(function* (dir: string) {
  const found: Array<OutsideItem> = [];

  for (const name of ["opencode.json", "opencode.jsonc"]) {
    if (yield* exists(join(dir, name))) {
      found.push(...yield* configFile(join(dir, name)));
    }
  }

  for (const name of ["skill", "skills"]) {
    found.push(...yield* skills(join(dir, name)));
  }

  found.push(...yield* pluginFolder(dir));

  for (const name of ["agent", "agents"]) {
    found.push(...yield* markdown("agent", join(dir, name), true));
  }

  for (const name of ["mode", "modes"]) {
    found.push(...yield* markdown("agent", join(dir, name), false));
  }

  for (const name of ["command", "commands"]) {
    found.push(...yield* markdown("command", join(dir, name), true));
  }

  return found;
});

const resolved = (path: string) => Effect.flatMap(FileSystem.FileSystem, (fs) => fs.realPath(path).pipe(Effect.orElseSucceed(() => path)));

/** The folder's AGENTS.md, or its CLAUDE.md when it has none, as OpenCode reads them. */
const instructionFile = Effect.fnUntraced(function* (dir: string) {
  for (const name of ["AGENTS.md", "CLAUDE.md"]) {
    if (yield* exists(join(dir, name))) {
      return [yield* item("instructions", name, join(dir, name))];
    }
  }

  return [];
});

// The skills installer's record: skill names and the source each came from.
// Only a plain owner/repo source is shown; anything else in the record isn't printed.
const SkillLock = looseStruct({
  skills: Schema.Record(Schema.String, looseStruct({ source: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[\w.-]+\/[\w.-]+$/)).pipe(Schema.catchDecoding(() => Effect.succeedNone))) })),
});

/** The skills `~/.agents/.skill-lock.json` records, with each one's source when it is a plain owner/repo name. */
const skillLock = Effect.fnUntraced(function* (home: string) {
  const fs = yield* FileSystem.FileSystem;
  const text = yield* fs.readFileString(join(home, ".agents/.skill-lock.json")).pipe(Effect.orElseSucceed(() => undefined));
  const document = text === undefined ? undefined : parseJson(text);

  if (document === undefined || Result.isFailure(document)) {
    return new Map<string, string | undefined>();
  }
  const read = decode(SkillLock, document.success);

  if (Result.isFailure(read)) {
    return new Map<string, string | undefined>();
  }

  return new Map(Object.entries(read.success.skills).map(([name, entry]) => [name, entry.source]));
});

/** Everything a session would load from `places`, by reading the folders; nothing is changed. */
export const scanOutside = Effect.fn("opencode.scanOutside")(function* (places: Places) {
  const { home, configDir, systemDir } = places;
  const claude = join(home, ".claude");
  const agents = join(home, ".agents");
  const globalRoots = new Set(yield* Effect.forEach([configDir, claude, agents, ...(systemDir === undefined ? [] : [systemDir])], resolved, { concurrency: 1 }));
  const found: Array<OutsideItem> = [];

  // The global AGENTS.md; ~/.claude/CLAUDE.md stands in when there is none.
  if (yield* exists(join(configDir, "AGENTS.md"))) {
    found.push(yield* item("instructions", "AGENTS.md", join(configDir, "AGENTS.md")));
  } else if (yield* exists(join(claude, "CLAUDE.md"))) {
    found.push(yield* item("instructions", "CLAUDE.md", join(claude, "CLAUDE.md"), ["read because there is no global AGENTS.md"]));
  }

  if (systemDir !== undefined) {
    found.push(...yield* configFolder(systemDir));
  }

  found.push(...yield* configFolder(configDir), ...yield* skills(join(claude, "skills")), ...yield* skills(join(agents, "skills")));

  // Above the office: config files, .opencode/ folders, compatibility skill folders, AGENTS.md.
  for (const { dir, instructions } of places.ancestors) {
    if (instructions) {
      found.push(...yield* instructionFile(dir));
    }

    for (const name of ["opencode.json", "opencode.jsonc"]) {
      const path = join(dir, name);

      if ((yield* exists(path)) && !globalRoots.has(yield* resolved(dirname(path)))) {
        found.push(...yield* configFile(path));
      }
    }

    const opencode = join(dir, ".opencode");

    if (!globalRoots.has(yield* resolved(opencode))) {
      found.push(...yield* configFolder(opencode));
    }

    for (const name of [".claude", ".agents"]) {
      if (!globalRoots.has(yield* resolved(join(dir, name)))) {
        found.push(...yield* skills(join(dir, name, "skills")));
      }
    }
  }

  const lock = yield* skillLock(home);
  const lockFolders = yield* Effect.forEach([join(agents, "skills"), join(claude, "skills"), join(configDir, "skills")], resolved, { concurrency: 1 });

  for (const entry of found) {
    if (entry.kind !== "skill" || !lock.has(entry.name) || !lockFolders.includes(yield* resolved(dirname(entry.path)))) {
      continue;
    }

    const source = lock.get(entry.name);

    entry.notes.push(`recorded in ~/.agents/.skill-lock.json by the skills installer${source === undefined ? "" : `, from ${source}`}`);
  }

  return found;
});

/** What the office itself provides, by name, with a label for each: the skills in its root's project skill folders, and package plugins. */
export type Provided = { skills: Map<string, string>; plugins: Map<string, string> };

/** What the session's server reported loading, as paths on this machine where it can read them. */
export type Loaded = { skills: Map<string, string>; plugins: Array<{ id?: string; path: string; active: boolean }> };

/**
 * One warning per outside skill or plugin that has the name of one the office provides, saying
 * which one loads as far as the server's answer shows: none without a running server, and the
 * office's only when the path the server loaded is in the office.
 */
export function shadowing(items: Array<OutsideItem>, provided: Provided, home: string, office: string, loaded?: Loaded): Array<string> {
  return items.flatMap((entry) => {
    const at = shortPath(home, entry.path);

    if (entry.kind === "skill") {
      const own = provided.skills.get(entry.name);

      if (own === undefined) {
        return [];
      }

      const winner = loaded?.skills.get(entry.name);

      // Without the server's answer, which one loads is not known: plugins can also register and remove skills.
      const verdict =
        loaded === undefined
          ? "which one loads depends on the server; office check reports it while OpenCode runs"
          : winner === undefined
            ? "the server reports no skill folder of that name loaded"
            : isSkill(entry, winner)
              ? "the server loads this outside one instead of the office's"
              : contains(office, winner)
                ? "the server loads the office's"
                : `the server loads another one outside the office, at ${shortPath(home, winner.endsWith(`${sep}SKILL.md`) ? dirname(winner) : winner)}`;

      return [`skill ${entry.name} at ${at} has the name of ${own}; ${verdict}`];
    }

    if (entry.kind === "plugin") {
      const own = provided.plugins.get(entry.name);

      if (own === undefined) {
        return [];
      }

      return [`plugin ${entry.name} at ${at} has the name of ${own}; OpenCode loads plugins outside the office first, and of two with the same plugin ID it keeps the first and rejects the office's as a duplicate`];
    }

    return [];
  });
}

/**
 * Adds what the server reported to the scan: whether each outside skill and plugin found on disk
 * loaded, and the outside ones it loaded that the scan didn't find (such as a `skills` entry in a
 * global config, or a skill in a folder the scan skips as a leftover).
 */
export const withLoaded = Effect.fn("opencode.withLoaded")(function* (items: Array<OutsideItem>, loaded: Loaded, office: string) {
  const sameFile = Effect.fnUntraced(function* (left: string, right: string) {
    return left === right || (yield* resolved(left)) === (yield* resolved(right));
  });

  const result: Array<OutsideItem> = [];

  for (const entry of items) {
    if (entry.kind === "skill") {
      const winner = loaded.skills.get(entry.name);

      // Compared as written, not resolved: two links to one skill folder are still two sources.
      if (winner !== undefined && isSkill(entry, winner)) {
        result.push(entry);
      } else {
        result.push(winner === undefined ? { ...entry, notes: [...entry.notes, "not loaded"] } : { ...entry, shadowedBy: winner.endsWith(`${sep}SKILL.md`) ? dirname(winner) : winner });
      }

      continue;
    }

    if (entry.kind === "plugin" && !isConfigFile(entry.path)) {
      let match: Loaded["plugins"][number] | undefined;

      for (const plugin of loaded.plugins) {
        if (yield* sameFile(plugin.path, entry.path)) {
          match = plugin;

          break;
        }
      }

      result.push(match === undefined ? { ...entry, notes: [...entry.notes, "not loaded"] } : { ...entry, name: match.id ?? entry.name, notes: [...entry.notes, ...(match.active ? [] : ["failed to load"])] });

      continue;
    }

    result.push(entry);
  }

  for (const [name, path] of loaded.skills) {
    if (path.includes("://") || contains(office, path) || result.some((entry) => entry.kind === "skill" && isSkill(entry, path))) {
      continue;
    }

    result.push({ kind: "skill", name, path: path.endsWith(`${sep}SKILL.md`) ? dirname(path) : path, notes: ["reported by the server"] });
  }

  for (const plugin of loaded.plugins) {
    if (contains(office, plugin.path)) {
      continue;
    }

    let listed = false;

    for (const entry of result) {
      if (entry.kind === "plugin" && (yield* resolved(entry.path)) === (yield* resolved(plugin.path))) {
        listed = true;

        break;
      }
    }

    if (listed) {
      continue;
    }

    result.push({ kind: "plugin", name: plugin.id ?? basename(plugin.path).replace(/\.(ts|js)$/, ""), path: plugin.path, notes: ["reported by the server", ...(plugin.active ? [] : ["failed to load"])] });
  }

  return result;
});

/** Whether the server's path for a skill (its SKILL.md, or a Markdown file) is this item. */
function isSkill(entry: OutsideItem, path: string): boolean {
  return path === entry.path || path === join(entry.path, "SKILL.md");
}

function isConfigFile(path: string): boolean {
  return /(^|[/\\])opencode\.jsonc?$/.test(path);
}

/** A path under the home as ~/…, others as they are. */
function shortPath(home: string, path: string): string {
  return contains(home, path) ? join("~", relative(home, path)) : path;
}

/** One line per item, in kind order, with paths under the home shortened to ~. */
export function describeOutside(items: Array<OutsideItem>, home: string): Array<string> {
  const short = (path: string) => shortPath(home, path);

  return outsideKinds.flatMap((kind) =>
    items.flatMap((entry) => {
      if (entry.kind !== kind) {
        return [];
      }

      const where = kind === "config" || kind === "instructions" ? short(entry.path) : `${entry.name}: ${short(entry.path)}`;
      const notes = [...(entry.target === undefined ? [] : [`links to ${entry.target}`]), ...entry.notes, ...(entry.shadowedBy === undefined ? [] : [`not loaded: ${short(entry.shadowedBy)} has the same name and wins`])];

      return [`${kind} ${where}${notes.length === 0 ? "" : ` (${notes.join("; ")})`}`];
    }),
  );
}
