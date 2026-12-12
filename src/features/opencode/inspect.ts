import { basename, dirname, join, relative, sep } from "node:path";
import { Effect, FileSystem } from "effect";
import { configFile, installedPanelNames, isRegistered, locate, panelDir, readPanelRecord } from "./desktop.ts";
import { OfficeError } from "../../office.ts";
import type { Gathered } from "../../gather.ts";
import { deliveredDifferences, readBundleRecords } from "./bundles.ts";
import type { Office } from "../../office.ts";
import { separateFolders } from "../../layout.ts";
import { cloneTarget, pluginClones } from "./delivery.ts";
import { configSources, conventionSources, projectDirectories } from "./native.ts";
import type { Source } from "./native.ts";
import { officeTarget, pluginFolder, readCopies } from "./ownership.ts";
import { exists, typeAt } from "./files.ts";

/** Desktop registrations can outlive the declaration or the entire package. */
const desktopSources = Effect.fnUntraced(function* (office: Office, { selected, assets }: Inspection) {
  const location = yield* locate(undefined, false);

  if (location.kind !== "app") {
    return ["desktop: app machine not inspected"];
  }

  const { machine } = location;
  const found: Array<string> = [];

  for (const name of (yield* installedPanelNames(machine)).sort()) {
    const record = yield* readPanelRecord(machine, name);

    if (record?.dir !== office.dir || record.office !== office.name || record.package !== name) {
      continue;
    }

    const dir = panelDir(machine, name);
    const registered = yield* isRegistered(machine, machine.url(name));
    const registration = registered === undefined ? "registration unknown" : registered ? "listed" : "not listed";

    const present = (yield* typeAt(join(dir, "gui-experimental.cjs"))) === "File";

    const label = !selected.has(name)
      ? "previously delivered panel"
      : assets.get(name)?.panel ? name : "retained panel, not declared by its package";

    found.push(`desktop: ${label} (${present ? "bundle present" : "bundle missing or not a regular file"}; ${registration} in app-machine ${basename(yield* configFile(machine))})`);
  }

  return found.length ? found : ["desktop: no panel installation recorded here for this office"];
});

const layoutFolders = new Set(["references", ...separateFolders]);

// Echo structural Office names only. An arbitrary directory, even one with ordinary filename
// syntax, may carry a credential. Ordinals refer to the single ancestor chain being inspected.
function scopePath(office: Office, dir: string) {
  if (dir === office.dir) {
    return "";
  }
  const parts = relative(office.dir, dir).split(sep);
  // The office's own layout folders; what is inside them is named only by position.
  const known = layoutFolders.has(parts[0]) ? 1 : 0;

  return parts.map((part, i) => i < known ? part : `<folder-${i + 1}>`).join("/");
}

const linkTarget = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;

  return (yield* typeAt(path)) === "SymbolicLink" ? yield* fs.readLink(path) : undefined;
});

/** Check the recorded bytes, without compiling or executing any plugin during inspection. */
export const bundleChecks = Effect.fn("opencode.bundleChecks")(function* (office: Office, copies: ReadonlySet<string>) {
  const records = yield* readBundleRecords(office);
  return Effect.fnUntraced(function* (name: string) {
    const record = records.get(name);
    const path = join(pluginFolder, name);
    if (!copies.has(name) || !record || !Object.hasOwn(record.files, "index.js") ||
        !Object.keys(record.files).every(file => /^(index|rpc|tui)\.js$/.test(file))) {
      return `${path}: missing or invalid bundle receipt; run office sync`;
    }
    const differences = yield* deliveredDifferences(join(office.dir, path), record.files);
    return differences.length ? `${path}: plugin bundle missing or changed; run office sync` : undefined;
  });
});

type Inspection = Pick<Gathered, "selected" | "assets">;

export const inspectProject = Effect.fn("opencode.inspectProject")(function* (folder: string, office: Office, gathered: Inspection) {
  const fs = yield* FileSystem.FileSystem;
  const dirs = yield* projectDirectories(office.dir, folder);
  const { selected, assets } = gathered;
  const managed = join(office.dir, pluginFolder);
  const matches = new Map<string, Array<string>>();
  const copies = yield* readCopies(office);
  const verify = yield* bundleChecks(office, copies);

  const lines = [
    `OpenCode sources for ${scopePath(office, dirs.at(-1) ?? office.dir) || "."} (office-relative; runtime not checked)`,
    "Ordinary project discovery inside the office only; external config, policies and runtime overrides are not evaluated.",
  ];

  function describe(dir: string, source: Source) {
    const part = scopePath(office, dir);
    const scope = !part ? "office" : `folder ${part}`;
    const line = `[${scope}] ${source.description}: ${source.origin}`;

    lines.push(line);

    if (source.identity) {
      const origins = matches.get(source.identity) ?? [];

      origins.push(line);
      matches.set(source.identity, origins);
    }
  }

  for (const prefix of ["", ".opencode"]) {
    for (const dir of dirs) {
      // Inspecting .opencode itself (or a child) reaches that same document by both walks.
      if (!prefix && dir !== office.dir && basename(dir) === ".opencode") {
        continue;
      }

      for (const file of ["opencode.json", "opencode.jsonc"]) {
        const origin = join(scopePath(office, dir), prefix, file);

        for (const source of yield* configSources(office.dir, join(dir, prefix, file), origin)) {
          describe(dir, source);
        }
      }
    }
  }

  for (const dir of dirs) {
    for (const [index, { path, identity }] of (yield* conventionSources(office.dir, dir)).entries()) {
      const name = basename(path);
      const target = dirname(path) === managed && (yield* fs.lstat(path)).type === "SymbolicLink" ? yield* fs.readLink(path) : undefined;
      const owned = target !== undefined && officeTarget(name, target);
      const copied = dirname(path) === managed && copies.has(name);
      const clone = !copied && owned && target === cloneTarget(name);
      const known = dirname(path) === managed && (selected.has(name) || office.plugins.some(item => item.name === name));
      const origin = join(scopePath(office, dir), ".opencode", basename(dirname(path)), known ? name : `<entry-${index + 1}>`);
      const state = selected.has(name) ? "selected package" : "not selected";
      const declared = office.plugins.some(item => item.name === name) ? "declared" : "not declared";
      const kind = copied ? `Office package copy (${state})` : clone ? `Office link to a Git clone (${declared})` : owned ? `Office package link (${state})` : "convention plugin candidate";

      describe(dir, { origin, description: identity ? kind : `${kind} (dangling)`, identity });
    }
  }

  for (const name of selected) {
    const paths = assets.get(name);
    const origin = `package ${name}`;
    describe(office.dir, { origin, description: `desired registration: server ${paths?.server ? "declared" : "withheld"}, desktop ${paths?.panel ? "declared" : "withheld"}` });
    if (paths?.server && (yield* verify(name))) {
      describe(office.dir, { origin, description: "declared server bundle missing or different" });
    }
  }

  for (const clone of pluginClones(office)) {
    const status = (yield* exists(join(clone.dir, ".git"))) ? ".git present; identity not checked" : "no checkout observed";
    const link = !copies.has(clone.name) && (yield* linkTarget(clone.link)) === cloneTarget(clone.name) ? `linked as ${pluginFolder}/${clone.name}` : `not linked as ${pluginFolder}/${clone.name}`;
    describe(office.dir, { origin: `office.ts plugins: ${clone.name} -> ${relative(office.dir, clone.dir)}`, description: `declared Git clone (${status}; ${link})` });
  }

  for (const [identity, sources] of matches) {
    if (sources.length > 1) {
      lines.push(`possible duplicate source (${identity.startsWith("npm:") ? "same package name or ID; versions not resolved" : "same filesystem target"}; activation not checked):`, ...sources.map(line => `  ${line}`));
    }
  }

  return [...lines, ...yield* desktopSources(office, gathered)];
}, Effect.catchTag("PlatformError", () => Effect.fail(new OfficeError({ message: "cannot inspect: an inventory path is unreadable" }))));
