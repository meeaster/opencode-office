// Deliver resolved requirements, tasks, install-once hooks and native bootstrap recipes.
//
// A package's setup goes in its own fragment, `.office/mise/<package>.toml`, beside
// `.office/packages/`: the tool's folder, entirely sync's and rewritten on every sync. It holds the
// [hooks] postinstall and the `<package>:install` task of a host install (with the package's switch
// on), its tasks, then a package's system setup where it applies (system.ts). A package with none
// of them has no fragment.
//
// mise doesn't load a fragment where it is. Fragments take effect only through links in mise's
// global conf.d (machine-files.ts), as does the office's `machine.toml`, which loads last; a
// mise.toml (the office's, a working repository's) wins over all of them in its folder, as project
// config wins over global. mise does load `mise/config.toml` and `mise.toml` in place below
// `.office/`, so `config` and `mise` are reserved package names, as is `machine`.
import { failure, type Change } from "../../lib/change.ts";
import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";

import { Schema } from "effect";

import { packageDeliveryDir } from "../../bound-paths.ts";
import type { Office } from "../../office.ts";
import { shellQuote } from "../tools/sfw.ts";
import { projectionPath } from "../tools/applied.ts";
import { fragmentOfficeRoot, systemApplyCommand, systemMarker, systemNotes, systemSection, systemState } from "./system.ts";
import type { ProjectedPackage } from "./projection.ts";
import { decode, type Parsed } from "../../parse.ts";
import { looseStruct } from "../../schema.ts";

/** Where sync writes packages' fragments: in the tool's `.office/`, where mise loads nothing by itself. */
const fragmentsFolder = ".office/mise";

/** The office's own machine-wide mise file, at its root, which mise doesn't load by itself either. */
export const machineFile = "machine.toml";

/** One TOML key path as written at the start of `text` (bare, "basic" and 'literal' keys joined by dots), and what follows it; undefined when it starts with none. */
function keyPath(text: string): { path: string[]; rest: string } | undefined {
  const path: string[] = [];
  let rest = text;

  for (;;) {
    rest = rest.trimStart();
    const match = /^"(?:[^"\\]|\\.)*"/.exec(rest) ?? /^'[^']*'/.exec(rest) ?? /^[A-Za-z0-9_-]+/.exec(rest);

    if (match === null) return undefined;
    const raw = match[0];
    let key: string | undefined = raw;

    // A quoted key is read as TOML reads it.
    if (!/^[A-Za-z0-9_-]/.test(raw)) {
      try {
        key = Object.keys(Bun.TOML.parse(`${raw} = 0`))[0];
      } catch {
        return undefined;
      }
    }

    if (key === undefined) return undefined;
    path.push(key);
    rest = rest.slice(raw.length).trimStart();

    if (!rest.startsWith(".")) return { path, rest };
    rest = rest.slice(1);
  }
}

// A mise file as far as its [tools] go.
const ToolsDocument = looseStruct({ tools: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)) });

/** `text` as mise reads it, without the [tools] entries `keys` names, and without [tools] once it is empty; undefined when it isn't such a file. */
function parsedWithout(text: string, keys: ReadonlySet<string>) {
  const read = decode(ToolsDocument, Bun.TOML.parse(text));

  if (!read.ok) return undefined;
  const { tools, ...rest } = read.value;
  const kept = Object.entries(tools ?? {}).filter(([key]) => !keys.has(key));

  return kept.length ? { ...rest, tools: Object.fromEntries(kept) } : rest;
}

/**
 * `text`, a mise TOML file, without the [tools] entries `keys` names, in any form TOML writes one
 * (`key = …` under [tools], a dotted `tools.key`, or a `[tools.key]` table), every other line as
 * written. The result must parse to the same document without those entries, as mise reads it;
 * undefined when it doesn't, such as for an entry whose text office can't place.
 */
export function withoutTools(text: string, keys: ReadonlySet<string>): string | undefined {
  let table: string[] = [];
  let dropping = false;

  const kept = text.split("\n").filter(line => {
    const header = /^\s*\[(?!\[)(.*)\]\s*(?:#.*)?$/.exec(line);
    const headerPath = header === null ? undefined : keyPath(header[1]);

    if (headerPath !== undefined && headerPath.rest === "") {
      table = headerPath.path;
      dropping = table[0] === "tools" && table.length > 1 && keys.has(table[1]);

      return !dropping;
    }

    if (/^\s*\[\[/.test(line)) {
      table = [];
      dropping = false;

      return true;
    }

    if (dropping) return false;
    const entry = keyPath(line);
    const full = entry !== undefined && entry.rest.startsWith("=") ? [...table, ...entry.path] : [];

    return !(full[0] === "tools" && full.length > 1 && keys.has(full[1]));
  }).join("\n");

  try {
    // Both without an empty [tools]: taking every entry out of a [tools] table leaves its header.
    const [after, wanted] = [parsedWithout(kept, new Set()), parsedWithout(text, keys)];

    return after !== undefined && Bun.deepEquals(after, wanted) ? kept : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What of the owner's machine.toml mise loads in an office whose packages require some of
 * its tools: the file without the [tools] entries `held` names (withoutTools, which admission
 * checks first). Those are the owner's holds of shared tools, which office.lock and the applied
 * tools carry (src/features/tools/), so mise's global config never selects a desired version. The
 * owner's file stays as it is.
 */
export function ownerProjection(text: string, held: ReadonlySet<string>): string {
  const kept = withoutTools(text, held);

  if (kept === undefined) throw new Error(`${machineFile}'s entries for ${[...held].join(", ")} can't be taken out of what mise loads; write each as key = "version" under [tools]`);

  return [`# office: ${machineFile} as mise loads it, without the shared tools the office's packages require (${[...held].join(", ")}), which office installs from office.lock. Written by office sync from ${machineFile}; edit that file instead.`, kept].join("\n");
}

/** The fragment that holds a package's mise setup. */
function fragmentPath(office: Office, name: string): string {
  return join(office.dir, fragmentsFolder, `${name}.toml`);
}

// The first line of every fragment sync writes, naming its package: how sync and check tell a
// package's fragment from one the office wrote itself.
const marker = /^# The mise setup of package ([a-z0-9][a-z0-9-]*)\./;

function header(name: string): string[] {
  return [
    `# The mise setup of package ${name}. office sync writes this file and rewrites it on every sync, so`,
    "# change nothing here. mise loads it through a global conf.d link, which office sync places, so",
    "# it applies in every folder.",
  ];
}

/** The package a fragment's first line names, or undefined for a file sync didn't write. */
function fragmentPackage(text: string): string | undefined {
  return marker.exec(text)?.[1];
}

/** The package whose setup the file at `path` holds, or undefined for one sync didn't write, such as machine.toml. */
export function fragmentOwner(path: string): string | undefined {
  return fragmentPackage(readFileSync(path, "utf8"));
}

// The office root as a fragment's hook and task find it: two levels up from the fragment's real
// folder, `.office/mise/`, read through its link in the global conf.d. mise runs a linked file's
// hooks and tasks from whatever folder it runs in, so a path relative to the office breaks. A
// task's `run` and `dir` don't get `config_source`, so the task takes it through `env`.
const officeRoot = fragmentOfficeRoot;

/**
 * What puts the applied shared tools' links (src/features/tools/applied.ts) first on a task's or
 * hook's PATH, so it runs the office's applied bun rather than whatever a global or desired pin
 * selects.
 */
function appliedFirst(office: Office): string {
  return `PATH=${shellQuote(projectionPath(office))}:"$PATH" `;
}

function installTask(item: ProjectedPackage) {
  return `${item.entry.name}:${item.claims.install?.name ?? "install"}`;
}

function afterInstall(item: ProjectedPackage): string {
  return item.claims.install?.executable === false ? `mise run ${installTask(item)} repairs or updates it` : "it updates itself";
}

/** Whether `path` is what a host install creates: a regular file, executable unless the install says otherwise. */
function installed(path: string, executable: boolean): boolean {
  try {
    if (!statSync(path).isFile()) return false;

    if (executable) accessSync(path, constants.X_OK);

    return true;
  } catch {
    return false;
  }
}

/**
 * The fragment's part for a host install, when it applies: a postinstall hook that runs its script
 * when the file it creates is missing, and the `<package>:install` task that runs it
 * unconditionally. Both are inline commands that find the script from the fragment's own path, so
 * they work from any folder; mise puts the office's tools on their PATH, `bun` among them.
 */
function hostSection(office: Office, item: ProjectedPackage): string | undefined {
  const install = item.claims.install;

  if (install === undefined) return undefined;

  const script = relative(office.dir, join(packageDeliveryDir(office.dir, item), install.script));
  const creates = install.ready.replace(/^~\//, "$HOME/");
  const test = install.executable ? "test -x" : "test -f";

  return [
    "[hooks]",
    `# ${install.description}, in ${install.ready}: installed by mise install on this office's machine when it is missing; ${afterInstall(item)}.`,
    `postinstall = ${JSON.stringify(`${test} "${creates}" || ${appliedFirst(office)}bun "${officeRoot}/${script}"`)}`,
    "",
    `[tasks.${JSON.stringify(installTask(item))}]`,
    `description = ${JSON.stringify(`Install or repair ${install.description} in ${install.ready}`)}`,
    `env = { OFFICE_ROOT = ${JSON.stringify(officeRoot)} }`,
    `run = ${JSON.stringify(`${appliedFirst(office)}bun "$OFFICE_ROOT/${script}"`)}`,
    "",
  ].join("\n");
}

/** A package's mise setup: the host install, then the system setup, each where it applies; undefined for neither. */
function fragmentSection(office: Office, item: ProjectedPackage): Parsed<string | undefined> {
  const system = systemSection(office, item);

  if (!system.ok) return system;

  const tasks = item.claims.tasks.map(task => {
    const path = relative(office.dir, join(packageDeliveryDir(office.dir, item), task.script));
    const runner = path.endsWith(".ts") ? "bun" : "bash";

    return [`[tasks.${JSON.stringify(`${item.entry.name}:${task.name}`)}]`, `description = ${JSON.stringify(task.description)}`, `env = { OFFICE_ROOT = ${JSON.stringify(officeRoot)} }`, `run = ${JSON.stringify(`${appliedFirst(office)}${runner} "$OFFICE_ROOT/${path}"`)}`, ""].join("\n");
  });

  const parts = [hostSection(office, item), ...tasks, system.value].filter((part) => part !== undefined);

  return { ok: true, value: parts.length === 0 ? undefined : parts.join("\n") };
}

/** The fragment's text for a package's setup. */
function fragmentText(name: string, section: string): string {
  return `${[...header(name), "", ...section.replace(/\n$/, "").split("\n")].join("\n")}\n`;
}

/** The line of the host install's task in a fragment, which tells sync's messages it is there. */
function hostMarker(item: ProjectedPackage): string {
  return `[tasks.${JSON.stringify(installTask(item))}]`;
}

/** The fragments in `.office/mise/` that sync wrote, by the package each names. */
function packageFragments(office: Office): Map<string, string> {
  const folder = join(office.dir, fragmentsFolder);
  const found = new Map<string, string>();

  if (!existsSync(folder)) return found;

  for (const file of readdirSync(folder).sort()) {
    if (!file.endsWith(".toml")) continue;

    const owner = fragmentPackage(readFileSync(join(folder, file), "utf8"));

    if (owner !== undefined) found.set(join(folder, file), owner);
  }

  return found;
}

/** Removes `.office/mise/`, and `.office/` with it, when deleting fragments left them empty. */
function removeEmptyFolders(office: Office): void {
  for (const folder of [fragmentsFolder, ".office"]) {
    const path = join(office.dir, folder);

    if (existsSync(path) && readdirSync(path).length === 0) rmdirSync(path);
  }
}

/** What changed in a package's setup, from `before` (the fragment's old text) to now, one line each. */
function sectionChanges(office: Office, item: ProjectedPackage, before: string, where: string): string[] {
  const name = item.entry.name;
  const lines: string[] = [];
  const host = hostSection(office, item);
  const install = item.claims.install?.description ?? "its host install";

  if (host === undefined && before.includes(hostMarker(item))) lines.push(`removed package ${name}'s install of ${install} from ${where}: its setup no longer selects the install`);
  else if (host !== undefined && !before.includes(host.trim())) lines.push(`wrote package ${name}'s install of ${install} to ${where}: mise install installs it once, through the link (or mise run ${installTask(item)})`);

  const system = item.system;
  const state = systemState(office, item);
  const part = systemSection(office, item);
  const wanted = part.ok ? part.value : undefined;

  if (system === undefined || state === undefined) return lines;

  if (wanted === undefined && before.includes(systemMarker(item))) lines.push(`removed package ${name}'s system setup, ${system.description}, from ${where}: ${state.applies ? "it no longer applies" : state.reason}; what it installed stays on the machine`);
  else if (wanted !== undefined && !before.includes(wanted.trim())) lines.push(`wrote package ${name}'s system setup, ${system.description}, to ${where}: ${systemApplyCommand} offers to apply it on this machine (mise asks for sudo); nothing else does`);

  return lines;
}

/**
 * Makes each installed package's fragment hold its setup where that applies, and deletes the
 * fragment of a package with none or that office.yaml no longer lists. `declared` names every
 * package office.yaml lists, so a package that fails to read keeps its fragment.
 */
function syncFragments(office: Office, installed: ProjectedPackage[], declared: string[]): Change[] {
  const changes: Change[] = [];

  for (const item of installed) {
    const name = item.entry.name;
    const path = fragmentPath(office, name);
    const where = relative(office.dir, path);
    const current = existsSync(path) ? readFileSync(path, "utf8") : undefined;
    const composed = fragmentSection(office, item);

    if (current !== undefined && fragmentPackage(current) !== name) {
      changes.push(failure(`FAILED package ${name}: ${where} is not the fragment office sync writes for it, so its mise setup isn't written; rename that file`));

      continue;
    }

    if (!composed.ok) {
      changes.push(failure(`FAILED package ${name}: ${composed.errors.join("; ")}; ${where} is left as it was`));

      continue;
    }

    const section = composed.value;

    if (section === undefined) {
      if (current === undefined) continue;

      rmSync(path);
      changes.push(...sectionChanges(office, item, current, where), `deleted ${where}, as package ${name} has no mise setup here`);

      continue;
    }

    const text = fragmentText(name, section);

    if (text === current) continue;

    mkdirSync(join(office.dir, fragmentsFolder), { recursive: true });
    writeFileSync(path, text);

    const said = sectionChanges(office, item, current ?? "", where);

    changes.push(...(said.length > 0 ? said : [`rewrote ${where}, package ${name}'s mise setup, as office sync writes it now`]));
  }

  for (const [path, owner] of packageFragments(office)) {
    if (declared.includes(owner)) continue;

    rmSync(path);
    changes.push(`deleted ${relative(office.dir, path)}, the mise setup of package ${owner}, which office.yaml no longer lists`);
  }

  removeEmptyFolders(office);

  return changes;
}

/**
 * Writes the packages' setup to their fragments. `declared` names every package office.yaml lists.
 * Returns one line per change; a refusal starts with FAILED.
 */
export function syncTools(office: Office, installed: ProjectedPackage[], declared: string[]): Change[] {
  return syncFragments(office, installed, declared);
}

/** Notes for a package's line in `office check`, and whether its setup is as it should be. */
type FragmentReport = { ok: boolean; notes: string[] };

/** The host install's notes: whether what it creates exists. */
function hostNotes(office: Office, item: ProjectedPackage): FragmentReport {
  const install = item.claims.install;

  if (install === undefined) return { ok: true, notes: [] };
  const what = install.description;

  // $HOME first, as the hook's test reads it.
  const path = install.ready.replace(/^~\//, `${process.env.HOME ?? homedir()}/`);

  if (installed(path, install.executable)) return { ok: true, notes: [`${what} installed in ${install.ready}; ${afterInstall(item)}`] };

  const wrong = install.executable ? "not an executable file" : "not a regular file";
  const state = existsSync(path) ? `is ${wrong} in ${install.ready}` : `is missing from ${install.ready}`;

  return { ok: false, notes: [`${what} ${state}; office up installs it (or mise install, or mise run ${installTask(item)}, once the office's tools are linked)`] };
}

/** What `office check` says of a package's fragment: whether it holds the setup sync writes. */
function setupNotes(office: Office, item: ProjectedPackage, section: string | undefined): FragmentReport {
  const path = fragmentPath(office, item.entry.name);
  const where = relative(office.dir, path);

  if (!existsSync(path)) return section === undefined ? { ok: true, notes: [] } : { ok: false, notes: [`${where} doesn't exist, so the package's host install or system setup is missing; office sync writes it`] };

  const text = readFileSync(path, "utf8");

  if (fragmentPackage(text) !== item.entry.name) return { ok: false, notes: [`${where} is not the fragment office sync writes for this package; rename it`] };

  if (section === undefined) return { ok: false, notes: [`${where} is left from a mise setup the package no longer has here; office sync deletes it`] };

  if (text !== fragmentText(item.entry.name, section)) return { ok: false, notes: [`${where} lacks or differs from the package's host install or system setup; office sync rewrites it`] };

  return { ok: true, notes: [`mise setup in ${where}`] };
}

/** What `office check` says of a package's fragment and its host install. */
export function fragmentNotes(office: Office, item: ProjectedPackage): FragmentReport {
  const composed = fragmentSection(office, item);
  const parts = [setupNotes(office, item, composed.ok ? composed.value : undefined), hostNotes(office, item), systemNotes(office, item)];

  return { ok: parts.every((part) => part.ok) && composed.ok, notes: [...parts.flatMap((part) => part.notes), ...(composed.ok ? [] : composed.errors)] };
}

/** Fragments of packages office.yaml no longer lists, for `office check`. */
export function orphanFragments(office: Office, declared: string[]): string[] {
  return [...packageFragments(office)].flatMap(([path, owner]) => (declared.includes(owner) ? [] : [`${relative(office.dir, path)} holds the mise setup of package ${owner}, which office.yaml no longer lists (office sync deletes it)`]));
}

/**
 * The office's machine-wide mise files, in the order mise loads their links in the global conf.d:
 * each package's fragment by name, and the office's own machine.toml last, so it wins.
 */
export function machineFiles(office: Office): string[] {
  const own = join(office.dir, machineFile);

  return [...packageFragments(office).keys(), ...(existsSync(own) ? [own] : [])];
}

/** The machine-wide file that pins versions, which `office upgrade-tools` bumps: machine.toml. */
export function pinnedMachineFiles(office: Office): string[] {
  return [join(office.dir, machineFile)].filter((path) => existsSync(path));
}

/** Files in `.office/mise/` sync didn't write, for `office check`: nothing links or bumps them. */
export function strayFragments(office: Office): string[] {
  const folder = join(office.dir, fragmentsFolder);

  if (!existsSync(folder)) return [];

  const ours = packageFragments(office);

  return readdirSync(folder)
    .map((file) => join(folder, file))
    .filter((path) => !ours.has(path))
    .map((path) => `${relative(office.dir, path)} isn't a fragment office sync wrote, and .office/ is the tool's, so nothing links it; move its tools to machine.toml`);
}
