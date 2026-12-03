import { dirname, join, relative, sep } from "node:path";
import { Effect, FileSystem, Result } from "effect";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type { ChildProcessSpawner } from "effect/process";
import { planCopy, stagingFolder } from "../../../sdk/copy-tree.ts";
import type { CopyPlan } from "../../../sdk/copy-tree.ts";
import { failure } from "../../lib/change.ts";
import type { Change } from "../../lib/change.ts";
import { renameNoReplace } from "../../lib/no-replace.ts";
import { PluginBundleError } from "../../lib/plugin-bundle.ts";
import { OfficeError } from "../../office.ts";
import type { Office } from "../../office.ts";
import type { InstalledPackages } from "../../loader/definitions/inventory.ts";
import { builtinSource, gitSelection, readRecord, sourceFile } from "../../loader/sources/copies.ts";
import type { ResolvedPackage } from "../../loader/sources/selection.ts";
import { validateAssets } from "./assets.ts";
import type { AssetPaths } from "./assets.ts";
import { bundlePackagePlugin, deliveredDifferences, readBundleRecords, recordCurrent, writeBundleRecords } from "./bundles.ts";
import type { BundleRecord } from "./bundles.ts";
import { readDeclarations, writeDeclarations } from "./declarations.ts";
import type { Declaration } from "./declarations.ts";
import { pluginEntrypoints } from "./entrypoints.ts";
import { officeFailure, typeAt } from "./files.ts";
import { occupied, serverUnit } from "./host-server.ts";
import { cloneFolder, entries, entry as entryAt, pluginFolder, readCopies, writeCopies } from "./ownership.ts";

export { stagingFolder };

/** Sync owns entries in these directories, never the targets of a redirected parent. */
export const requirePluginDestination = Effect.fn("opencode.requirePluginDestination")(function* (office: Office) {
  const fs = yield* FileSystem.FileSystem;

  for (const folder of [".opencode", pluginFolder, ".office", cloneFolder, stagingFolder]) {
    const info = yield* fs.lstat(join(office.dir, folder)).pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)));

    if (info && info.type !== "Directory") {
      return yield* new OfficeError({ message: `cannot deliver plugins: ${folder} is not an office directory (refusing to follow or replace it)` });
    }
  }
}, officeFailure);

/** Each `plugins:` entry: its checkout in `.office/plugins/<name>`, linked as `.opencode/plugins/<name>`. */
export function pluginClones(office: Office) {
  return office.plugins.map(plugin => ({ ...plugin, kind: "plugin" as const, dir: join(office.dir, cloneFolder, plugin.name), link: join(office.dir, pluginFolder, plugin.name) }));
}

/** The link text for a clone, from the root's `.opencode/plugins/`. */
export function cloneTarget(name: string) {
  return `../../${cloneFolder}/${name}`;
}

export const declarationBinding = Effect.fn("opencode.declarationBinding")(function* (item: ResolvedPackage) {
  if (item.kind !== "local" && (yield* typeAt(join(item.dir, sourceFile))) !== "File") {
    return undefined;
  }
  const record = item.kind === "local" ? undefined : yield* readRecord(item.dir);
  let source: string = item.kind;

  if (item.kind === "remote") {
    const selected = item.entry.source;

    if (!selected || !record || !("repo" in record) || record.repo !== selected.repo || record.path !== selected.path || record.ref !== selected.ref) {
      return undefined;
    }
    source = `${gitSelection(selected)}:${record.commit}`;
  } else if (item.kind === "built-in") {
    if (!record || "repo" in record) {
      return undefined;
    }
    source = builtinSource(record.files);
  }

  const text = new TextEncoder().encode(JSON.stringify([source, item.entry.settings]));

  return yield* Digest.Digest.use((digest) => digest.digestHex(Digest.sha256, text)).pipe(Effect.provide(Digest.layerWebCrypto));
}, officeFailure);

/** A built-in's plugin is copied as the tool built it, a pulled package's is bundled from its registered folder, and a local package's is linked. */
export type Plugin = { kind: "copy" | "bundle"; source: string } | { kind: "link"; target: string };

/** How sync delivers a package's registered server folder `source`, at `.opencode/plugins/<name>`. */
export function pluginOf(office: Office, item: ResolvedPackage, source: string): Plugin {
  if (item.kind === "local") {
    return { kind: "link", target: relative(join(office.dir, pluginFolder), source) };
  }

  return { kind: item.kind === "remote" ? "bundle" : "copy", source };
}

/** Uses this run's registrations, or observes those of the last sync when no collection is available. */
export const withPluginPlan = Effect.fn("opencode.withPluginPlan")(function* (office: Office, installed: InstalledPackages, collected?: ReadonlyMap<string, AssetPaths>) {
  const plugins = new Map<string, Plugin>();
  const panels = new Map<string, string>();
  const problems = [...installed.problems];
  let conflict = false;
  const unread = new Set(installed.unread);
  const saved = collected ? undefined : yield* readDeclarations(office);
  const declarations = new Map<string, Declaration>();
  const copies = yield* readCopies(office);

  for (const name of unread) {
    // Unknown source: withhold both outputs, never restore a previous declaration as new authority.
    declarations.set(name, { state: "unavailable" });
  }

  for (const item of installed.installed) {
    const { entry, dir } = item;

    const registered = Effect.gen(function* () {
      const old = saved?.get(entry.name);
      const fresh = collected?.get(entry.name);

      if (!fresh && !old) {
        return {};
      }

      declarations.set(entry.name, { state: "unavailable" });
      const binding = yield* declarationBinding(item);

      if (!binding) {
        return yield* new OfficeError({ message: "package source has changed; sync its selected revision" });
      }

      let paths: AssetPaths;

      if (fresh) {
        paths = fresh;
      } else if (old?.state !== "declared" || old.binding !== binding) {
        return yield* new OfficeError({ message: "no current successful OpenCode registration; run office sync --packages" });
      } else {
        paths = old.paths;
      }

      yield* validateAssets(office.dir, dir, paths);
      declarations.set(entry.name, { state: "declared", binding, paths });

      return paths;
    });

    // Whatever stops reading one package's registration is that package's problem, as a catch of everything was.
    const read = yield* registered.pipe(Effect.catchDefect((defect) => Effect.fail(defect)), Effect.result);

    if (Result.isFailure(read)) {
      unread.add(entry.name);
      problems.push({ packages: [entry.name], message: `OpenCode registration: ${read.failure instanceof Error ? read.failure.message : "failed"}` });
      continue;
    }

    const paths = read.success;

    if (paths.panel) {
      panels.set(entry.name, join(dir, paths.panel));
    }

    if (!paths.server) {
      continue;
    }
    const plugin = join(item.kind === "local" ? dir : join(office.dir, ".office/packages", entry.name), paths.server);
    const at = `${pluginFolder}/${entry.name}`;
    const existing = yield* entryAt(office, entry.name, copies);
    const taken = existing !== undefined && !existing.office;

    const problem = taken
      ? `its plugin would be ${at}, which holds a plugin of this office's own (no Office copy or link owns it)`
      : office.plugins.some(cloned => cloned.name === entry.name)
        ? `its plugin would be ${at}, where the plugins: entry ${entry.name} is cloned`
        : undefined;

    if (problem !== undefined) {
      const message = `${problem}, so it isn't delivered; rename one of them`;

      if (taken) {
        conflict = true;
      }
      problems.push({ packages: [entry.name], message });
    } else {
      plugins.set(entry.name, pluginOf(office, item, plugin));
    }
  }

  return { ...installed, unread, plugins, panels, declarations, problems, conflict };
});

/** The packages with their plugin plan, as `withPluginPlan` makes it. */
export type PluginPlan = Effect.Success<ReturnType<typeof withPluginPlan>>;

export const pluginProblem = Effect.fn("opencode.pluginProblem")(function* (office: Office, name: string, plugin: Plugin, copies: ReadonlySet<string>) {
  const at = `${pluginFolder}/${name}`;
  const current = yield* entryAt(office, name, copies);

  if (plugin.kind === "link") {
    if (current?.copied || current?.target !== plugin.target) {
      return `${at} isn't linked to ${plugin.target}; office sync links it${current?.office && !current.copied && current.target !== undefined ? `; ${restartNotice(name)}` : ""}`;
    }

    return undefined;
  }

  if (plugin.kind === "bundle") {
    return yield* bundleProblem(office, name, plugin.source, current?.copied === true);
  }

  if (!current?.copied) {
    return `${at} is missing its Office copy; office sync copies it`;
  }

  const compared = yield* planCopy(plugin.source, join(office.dir, at)).pipe(Effect.result);

  if (Result.isFailure(compared)) {
    return `${at}: ${compared.failure.message}`;
  }

  const { differences } = compared.success;

  if (differences.length) {
    return `${at} differs from the package's plugin (${differences.map(path => join(at, path)).join(", ")}); office sync restores it`;
  }

  return undefined;
});

/**
 * What is wrong with a pulled package's delivered bundle. It bundles only when its record no longer
 * describes the package's sources, and then compares bytes, so a new office that bundles the same
 * sources the same way reports nothing.
 */
const bundleProblem = Effect.fnUntraced(function* (office: Office, name: string, source: string, copied: boolean) {
  const at = `${pluginFolder}/${name}`;
  const record = (yield* readBundleRecords(office)).get(name);

  if (copied && record && (yield* recordCurrent(office.dir, source, record))) {
    const differences = yield* deliveredDifferences(join(office.dir, at), record.files);

    return differences.length ? `${at} differs from the package's plugin (${differences.map(path => join(at, path)).join(", ")}); office sync restores it` : undefined;
  }

  const built = yield* bundlePackagePlugin(office.dir, name, source).pipe(Effect.result);

  if (Result.isFailure(built)) {
    return `${at}: its plugin can't be bundled: ${built.failure.message}`;
  }

  if (!copied) {
    return `${at} is missing its Office copy; office sync bundles it`;
  }
  const differences = yield* deliveredDifferences(join(office.dir, at), built.success.record.files);

  return differences.length ? `${at} is an earlier bundle of the package's plugin (${differences.map(path => join(at, path)).join(", ")}); office sync bundles it again` : undefined;
});

/**
 * Places the link `path` -> `target`. It is made in `.office/tmp/`, never as a dot-name in a folder
 * OpenCode scans, and renamed into place without replacement. `previous` is the target text of
 * Office's link there to remove first; the new link is made before that removal, so it is a new
 * entry, which OpenCode notices even when the text is the same. Where the filesystem can't rename
 * without replacing, the link is created in place, which also never replaces anything.
 */
export const placeLink = Effect.fn("opencode.placeLink")(function* (office: Office, path: string, target: string, previous?: string) {
  const fs = yield* FileSystem.FileSystem;
  const at = relative(office.dir, path);
  const staging = join(office.dir, stagingFolder);
  yield* fs.makeDirectory(staging, { recursive: true });
  const id = yield* SecureRandom.SecureRandom.use((random) => random.uuidV4()).pipe(Effect.provide(SecureRandom.layerWebCrypto));
  const staged = join(staging, `link-${id}`);

  yield* Effect.scoped(Effect.gen(function* () {
    yield* Effect.acquireRelease(fs.symlink(target, staged), () => fs.remove(staged, { force: true }).pipe(Effect.ignore));
    // What a failure leaves: either nothing changed, or Office's previous link is already gone.
    let outcome = "nothing there was replaced";

    if (previous !== undefined) {
      if ((yield* fs.readLink(path)) !== previous) {
        return yield* new OfficeError({ message: `kept changed ${at}; retry sync after the edit` });
      }
      yield* fs.remove(path);
      outcome = `Office's previous link (to ${previous}) was removed, and no entry of anyone else's was replaced; office sync links it again`;
    }

    yield* fs.makeDirectory(dirname(path), { recursive: true });

    const renamed = yield* renameNoReplace(staged, path).pipe(Effect.result);

    if (Result.isSuccess(renamed)) {
      return;
    }
    const { code } = renamed.failure;

    if (!["EINVAL", "ENOSYS"].includes(code)) {
      return yield* new OfficeError({ message: `could not place ${at} (${code}); ${outcome}` });
    }

    // Exclusive creation.
    yield* fs.symlink(target, path).pipe(Effect.catchTag("PlatformError", () => Effect.gen(function* () {
      const there = (yield* typeAt(path).pipe(Effect.orElseSucceed(() => undefined))) !== undefined;

      return yield* new OfficeError({ message: `could not place ${at}${there ? " (something else appeared there)" : ""}; ${outcome}` });
    })));
  }));
}, officeFailure);

const unlinkPlugin = Effect.fnUntraced(function* (folder: string, name: string, target: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = join(folder, name);

  if ((yield* fs.readLink(path)) !== target) {
    return yield* new OfficeError({ message: `kept changed ${pluginFolder}/${name}; retry sync after the edit` });
  }
  yield* fs.remove(path);
});

/** A running server loads a new or moved link at its own path, where the plugin's imports don't resolve, until it restarts. */
function linkRestartNotice(office: Office, names: ReadonlyArray<string>) {
  const how = office.opencode.managed === undefined ? `restart the server at ${office.opencode.url}` : `systemctl --user restart ${serverUnit(office)}, from a terminal outside OpenCode`;

  return `restart OpenCode to load plugin ${names.join(", ")}: a running server doesn't follow a new or moved plugin link (${how})`;
}

function restartNotice(name: string) {
  return `restart OpenCode to pick up ${name}: it keeps the previous target of a moved plugin link`;
}

/** Changes the office's exclusions for one path at once: the exclusions capability's `updateExcluded`, adding it. */
export type ExcludeOne = (path: string) => Effect.Effect<ReadonlyArray<string>, OfficeError, FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner>;

/** Each folder from `office` down to `path` is a real one; `create` makes a missing one. */
const realFolders = Effect.fnUntraced(function* (office: string, path: string, create = false) {
  const fs = yield* FileSystem.FileSystem;
  let folder = office;

  for (const part of relative(office, path).split(sep)) {
    if (!part) {
      continue;
    }
    folder = join(folder, part);
    const type = yield* typeAt(folder);

    if (type === "Directory") {
      continue;
    }

    if (type === undefined && create) {
      yield* fs.makeDirectory(folder);
    } else {
      return yield* new OfficeError({ message: `cannot deliver copy through ${folder}: expected a real folder` });
    }
  }
});

/** Excludes a copy's future folder before it is claimed, checking its ignore rules even when it replaces a link. */
export const excludeCopy = Effect.fn("opencode.excludeCopy")(function* (office: string, path: string, exclude: ExcludeOne) {
  const fs = yield* FileSystem.FileSystem;
  const target = join(office, path);
  const folder = `${path}/`;

  if ((yield* typeAt(target)) !== "SymbolicLink") {
    return yield* exclude(folder);
  }

  // Git cannot check a directory path through an existing link. Keep the link itself for rollback.
  const lines = [...(yield* exclude(path))];
  const staging = join(office, stagingFolder);

  yield* realFolders(office, staging, true);
  yield* realFolders(office, dirname(target));
  const previous = join(staging, `link-${yield* SecureRandom.SecureRandom.use(random => random.uuidV4()).pipe(Effect.provide(SecureRandom.layerWebCrypto))}`);

  yield* fs.rename(target, previous);
  lines.push(...yield* exclude(folder).pipe(Effect.catch(error => Effect.gen(function* () {
    yield* realFolders(office, dirname(target));

    if ((yield* typeAt(target)) !== undefined) {
      return yield* new OfficeError({ message: `${path} appeared during sync; the previous link is at ${previous}` });
    }
    yield* fs.rename(previous, target);

    return yield* error;
  }))));
  yield* fs.remove(previous);

  return lines;
}, officeFailure);

export const deliverPlugins = Effect.fn("opencode.deliverPlugins")(function* (office: Office, installed: PluginPlan, exclude: ExcludeOne) {
  const fs = yield* FileSystem.FileSystem;

  yield* requirePluginDestination(office);

  for (const item of installed.installed) {
    const claim = installed.declarations.get(item.entry.name);

    if (claim?.state === "declared") {
      yield* validateAssets(office.dir, item.dir, claim.paths);
    }
  }

  const changes: Array<Change> = [];
  const folder = join(office.dir, pluginFolder);
  const copies = yield* readCopies(office);
  const current = new Map((yield* entries(office, copies)).map(item => [item.name, item]));
  const cloned = new Set(office.plugins.map(plugin => plugin.name));
  const plans = new Map<string, CopyPlan>();

  const plan = (name: string, source: string) => Effect.gen(function* () {
    plans.set(name, yield* planCopy(source, join(folder, name), yield* pluginEntrypoints(source)).pipe(Effect.mapError(error => new OfficeError({ message: error.message }))));
  });

  // A bundle that is current, or that can't be made, keeps the delivered copy as it is.
  const kept = new Set<string>();
  const records = yield* readBundleRecords(office);
  const bundled = new Map<string, BundleRecord>();

  for (const [name, plugin] of installed.plugins) {
    if (plugin.kind === "copy") {
      yield* plan(name, plugin.source);
    }

    if (plugin.kind !== "bundle") {
      continue;
    }
    const record = records.get(name);

    if (copies.has(name) && record && (yield* recordCurrent(office.dir, plugin.source, record)) && (yield* deliveredDifferences(join(folder, name), record.files)).length === 0) {
      kept.add(name);
      bundled.set(name, record);
      continue;
    }

    const built = yield* bundlePackagePlugin(office.dir, name, plugin.source).pipe(Effect.catchTag("PluginBundleError", error => Effect.succeed(error)));

    if (built instanceof PluginBundleError) {
      changes.push(failure(`FAILED package ${name}: its plugin can't be bundled, so ${pluginFolder}/${name} is left as it was: ${built.message}`));
      kept.add(name);

      if (record) {
        bundled.set(name, record);
      }
      continue;
    }

    yield* fs.makeDirectory(join(office.dir, stagingFolder), { recursive: true });
    const staged = yield* fs.makeTempDirectoryScoped({ directory: join(office.dir, stagingFolder), prefix: "bundle-" });

    for (const [file, text] of built.files) {
      yield* fs.writeFileString(join(staged, file), text);
      yield* fs.chmod(join(staged, file), 0o644);
    }

    yield* plan(name, staged);
    bundled.set(name, built.record);
  }

  yield* writeDeclarations(office, installed.declarations);

  for (const name of copies) {
    if (installed.unread.has(name) || plans.has(name) || kept.has(name)) {
      continue;
    }
    yield* requirePluginDestination(office);
    yield* fs.remove(join(folder, name), { recursive: true, force: true });
    copies.delete(name);
    yield* writeCopies(office, copies);
    current.delete(name);
    const transition = cloned.has(name) || installed.plugins.has(name);

    changes.push(`removed plugin copy ${pluginFolder}/${name}${transition ? `; restart OpenCode to pick up ${name} if it loaded the previous delivery` : ""}`);
  }

  for (const [name, item] of current) {
    if (!item.office || item.copied || item.target === undefined || installed.unread.has(name) || installed.plugins.has(name) || (cloned.has(name) && item.target === cloneTarget(name))) {
      continue;
    }
    yield* unlinkPlugin(folder, name, item.target);
    changes.push(cloned.has(name) ? `unlinked ${pluginFolder}/${name} for the plugins: entry of that name; ${restartNotice(name)}` : `unlinked ${pluginFolder}/${name}`);
  }

  const placed: Array<string> = [];

  for (const [name, plugin] of installed.plugins) {
    const at = `${pluginFolder}/${name}`;
    const target = current.get(name)?.target;

    if (plugin.kind === "link") {
      if (target === plugin.target) {
        continue;
      }
      yield* placeLink(office, join(folder, name), plugin.target, target);
      changes.push(target === undefined ? `linked ${at}` : `relinked ${at} to ${plugin.target}`);
      placed.push(name);
      continue;
    }

    const copy = plans.get(name);

    if (!copy?.differences.length) {
      continue;
    }

    const recorded = copies.has(name);
    const existing = yield* entryAt(office, name, copies);

    if (!recorded && (target === undefined ? existing !== undefined : existing?.target !== target)) {
      return yield* new OfficeError({ message: `kept changed ${at}; retry sync after the edit` });
    }
    changes.push(...yield* excludeCopy(office.dir, at, exclude));

    if (!recorded) {
      copies.add(name);
      yield* writeCopies(office, copies);
    }

    yield* copy.write(office.dir).pipe(Effect.mapError(error => new OfficeError({ message: error.message })));
    changes.push(`${plugin.kind === "bundle" ? "bundled" : "copied"} plugin ${at}`);
  }

  if (JSON.stringify([...bundled].sort(([a], [b]) => a.localeCompare(b))) !== JSON.stringify([...records].sort(([a], [b]) => a.localeCompare(b)))) {
    yield* writeBundleRecords(office, bundled);
  }

  if (placed.length > 0 && (yield* occupied(office))) {
    changes.push(linkRestartNotice(office, placed));
  }

  return changes;
}, officeFailure, Effect.scoped);

