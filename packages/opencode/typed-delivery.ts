import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Effect, FileSystem, Schema } from "effect";
import { canonicalJson } from "@office/core/sdk/applied-settings";
import { sha256 } from "./hash.ts";
import { renameNoReplace } from "./no-replace.ts";
import type { Entry, OfficeInfo, PrepareSyncInputs } from "@office/core/sdk";
import { PackageError } from "@office/core/sdk";
import type { ServerPlugin } from "./handles.ts";
import { opencode } from "./handles.ts";
import { validateAssets } from "./assets.ts";
import { bundlePackagePlugin, deliveredDifferences, readBundleRecords, recordCurrent, writeBundleRecords } from "./bundles.ts";
import type { BundleRecord } from "./bundles.ts";
import { requirePluginDestination } from "./delivery.ts";
import { officeFailure, readText, typeAt } from "./files.ts";
import { copyFolder, pluginFolder, readCopies, writeCopies } from "./ownership.ts";

const pluginAssets = (id: string, digest: string) => join(".office/runtime/plugins", id, digest);
const error = (message: string) => new PackageError({ message });
const skill = Schema.Struct({ description: Schema.String.check(Schema.makeFilter(text => text.trim() !== "")) });

const validateSkill = Effect.fnUntraced(function* (path: string) {
  const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(yield* readText(path));
  const malformed = () => error(`${path}: expected skill front matter with a description`);
  if (!header) {
    return yield* malformed();
  }
  const meta = yield* Effect.try({ try: () => Bun.YAML.parse(header[1]), catch: malformed });
  yield* Schema.decodeUnknownEffect(skill)(meta).pipe(Effect.mapError(malformed));
});

const retainedDigest = Effect.fnUntraced(function* (path: string, validate: boolean = false) {
  const fs = yield* FileSystem.FileSystem;
  const folders = [""];
  const files: Array<{ path: string; mode: number }> = [];
  if ((yield* fs.lstat(path)).type !== "Directory" || (yield* fs.realPath(path)) !== path) {
    return yield* error(`expected a real directory without redirects: ${path}`);
  }
  for (const folder of folders) {
    for (const name of yield* fs.readDirectory(join(path, folder))) {
      const file = join(folder, name);
      const full = join(path, file);
      const stat = yield* fs.lstat(full);
      if (stat.type === "Directory") {
        folders.push(file);
      } else if (stat.type === "File") {
        files.push({ path: file, mode: stat.mode & 0o7777 });
        if (validate && /^package\/skills\/[^/]+\/SKILL\.md$/.test(file)) {
          yield* validateSkill(full);
        }
      } else {
        return yield* error(`expected a regular file or directory without redirects: ${full}`);
      }
    }
  }
  files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const rows = yield* Effect.forEach(files, Effect.fnUntraced(function* (file) {
    return [file.path, file.mode, sha256(yield* fs.readFile(join(path, file.path)))];
  }), { concurrency: 8 });
  return sha256(JSON.stringify(rows));
});

const candidate = Effect.fnUntraced(function* (office: OfficeInfo, staging: string, pkg: Entry<ServerPlugin>, previous: BundleRecord | undefined, resolution: string) {
  const { owner: id, settings } = pkg;
  const source = join(pkg.source.dir, pkg.value.directory);
  const prefix = pkg.source.collection === "@office/core" ? "office.core." : pkg.source.kind === "workspace" ? `office.${office.name}.` : "";
  const fs = yield* FileSystem.FileSystem;
  const assets = join(staging, "plugin-assets", id);
  const entries = join(staging, "plugins", id);
  const text = canonicalJson({ packages: { [id]: settings } });
  const target = join(office.dir, pluginFolder, id);
  const key = sha256(JSON.stringify([resolution, id, prefix, yield* retainedDigest(pkg.folder), text]));
  if (previous?.binding?.key === key && (yield* typeAt(target)) === "Directory" && (yield* recordCurrent(office.dir, source, previous))) {
    const retained = join(office.dir, pluginAssets(id, previous.binding.digest));
    if (yield* typeAt(retained)) {
      return { id, assets: undefined, content: previous.binding.content, target, entries: undefined, record: previous, retained };
    }
  }
  yield* fs.makeDirectory(assets, { recursive: true });
  yield* fs.copy(pkg.folder, join(assets, "package"), { overwrite: false });
  yield* fs.writeFileString(join(assets, "settings.json"), text, { flag: "wx", mode: 0o600 });
  const content = yield* retainedDigest(assets, true);
  const built = yield* bundlePackagePlugin(office.dir, id, source, prefix).pipe(
    Effect.catchTag("PluginBundleError", failure => Effect.fail(error(`package ${id}: cannot bundle plugin: ${failure.message}`))),
  );
  const digest = sha256(JSON.stringify([id, content, built.record.inputs, built.record.files]));
  const binding = `const __officeBinding = ${JSON.stringify({ package: id, assets: pluginAssets(id, digest) })};\n`;
  const files: Record<string, string> = {};
  yield* fs.makeDirectory(entries, { recursive: true });
  for (const [name, text] of built.files) {
    const path = join(entries, name);
    const output = binding + text;
    yield* fs.writeFileString(path, output, { flag: "wx" });
    yield* fs.chmod(path, 0o644);
    files[name] = sha256(output);
  }
  return {
    id, assets, entries, content, record: { ...built.record, files, binding: { key, digest, content } },
    retained: join(office.dir, pluginAssets(id, digest)),
    target,
  };
});

type Candidate = Effect.Success<ReturnType<typeof candidate>>;

const retained = Effect.fnUntraced(function* (office: OfficeInfo, item: Candidate) {
  for (const path of [".office/runtime", ".office/runtime/plugins", `.office/runtime/plugins/${item.id}`]) {
    const type = yield* typeAt(join(office.dir, path));
    if (type && type !== "Directory") {
      return yield* error(`cannot deliver plugin through ${path}: expected a real directory`);
    }
  }
  if (!(yield* typeAt(item.retained))) {
    return false;
  }
  if ((yield* retainedDigest(item.retained)) !== item.content) {
    return yield* error(`package ${item.id}: retained plugin assets changed at ${item.retained}`);
  }
  return true;
});

const unchanged = Effect.fnUntraced(function* (target: string, record?: BundleRecord) {
  if (!record || !Object.keys(record.files).every(name => /^(index|rpc|tui)\.js$/.test(name))) {
    return false;
  }
  return (yield* typeAt(target)) === "Directory" && !(yield* deliveredDifferences(target, record.files)).length;
});

const receipts = Effect.fnUntraced(function* (office: OfficeInfo) {
  yield* requirePluginDestination(office);
  const copies = yield* readCopies(office);
  const path = join(office.dir, copyFolder, "bundles.json");
  const type = yield* typeAt(path);
  if (type && type !== "File") {
    return yield* error(`${path} is not a regular file`);
  }
  return { copies, records: yield* readBundleRecords(office) };
});

type Receipts = Effect.Success<ReturnType<typeof receipts>>;

const inspect = Effect.fnUntraced(function* (office: OfficeInfo, items: Array<Candidate>, previous: Receipts) {
  const present = new Set<string>();
  const reusable = new Set<string>();
  for (const item of items) {
    if (yield* typeAt(item.target)) {
      if (!previous.copies.has(item.id) || !(yield* unchanged(item.target, previous.records.get(item.id)))) {
        return yield* error(`cannot replace unowned or changed plugin ${pluginFolder}/${item.id}`);
      }
      present.add(item.id);
    } else if (!item.entries) {
      return yield* error(`plugin ${item.id} disappeared during sync; retry`);
    }
    if (yield* retained(office, item)) {
      reusable.add(item.id);
    } else if (!item.assets) {
      return yield* error(`retained assets for ${item.id} disappeared during sync; retry`);
    }
  }
  return { present, reusable };
});

const place = (source: string, target: string) => renameNoReplace(source, target).pipe(Effect.mapError(reason => error(reason.message)));

const deliver = Effect.fn("opencode.deliverPreparedPlugins")(function* (office: OfficeInfo, items: Array<Candidate>, previous: Receipts) {
  const fs = yield* FileSystem.FileSystem;
  if (!isDeepStrictEqual(previous, yield* receipts(office))) {
    return yield* error("plugin receipts changed during sync; retry");
  }
  const { present, reusable } = yield* inspect(office, items, previous);
  const records = new Map(items.map(item => [item.id, item.record]));
  const copies = new Set(records.keys());
  const changes: Array<string> = [];
  for (const item of items) {
    if (item.assets && !reusable.has(item.id)) {
      yield* fs.makeDirectory(dirname(item.retained), { recursive: true });
      yield* place(item.assets, item.retained);
    }
    if (!item.entries) {
      continue;
    }
    if (!present.has(item.id)) {
      yield* fs.makeDirectory(dirname(item.target), { recursive: true });
      yield* place(item.entries, item.target);
    } else {
      const old = previous.records.get(item.id)?.files ?? {};
      if (isDeepStrictEqual(old, item.record.files)) {
        continue;
      }
      // Replace the server last, after any auxiliary entrypoints.
      for (const name of Object.keys(item.record.files).sort().reverse()) {
        yield* fs.rename(join(item.entries, name), join(item.target, name));
      }
      for (const name of Object.keys(old)) {
        if (!Object.hasOwn(item.record.files, name)) {
          yield* fs.remove(join(item.target, name));
        }
      }
    }
    changes.push(`bundled plugin ${pluginFolder}/${item.id}`);
  }
  for (const id of previous.copies) {
    const target = join(office.dir, pluginFolder, id);
    if (copies.has(id) || !(yield* typeAt(target))) {
      continue;
    }
    if (!(yield* unchanged(target, previous.records.get(id)))) {
      changes.push(`kept changed plugin ${pluginFolder}/${id}`);
      continue;
    }
    yield* fs.remove(target, { recursive: true });
    changes.push(`removed plugin ${pluginFolder}/${id}`);
  }
  if (!isDeepStrictEqual(records, previous.records)) {
    yield* writeBundleRecords(office, records);
  }
  if (!isDeepStrictEqual(copies, previous.copies)) {
    yield* writeCopies(office, copies);
  }
  return changes;
}, officeFailure);

/** Resolve imports in the verified installation, and freeze assets from the filtered staging copy. */
export const preparePlugins = Effect.fn("opencode.preparePlugins")(function* ({ office, entries, stagingDir, resolutionKey }: Pick<PrepareSyncInputs<unknown>, "office" | "entries" | "stagingDir" | "resolutionKey">) {
  const previous = yield* receipts(office);
  const items: Array<Candidate> = [];
  for (const row of entries(opencode.plugins)) {
    const paths = { server: row.value.directory };
    yield* validateAssets(row.source.dir, row.source.dir, paths);
    yield* validateAssets(row.folder, row.folder, paths);
    items.push(yield* candidate(office, stagingDir, row, previous.records.get(row.owner), resolutionKey));
  }
  for (const row of entries(opencode.panels)) {
    const paths = { panel: row.value.file };
    yield* validateAssets(row.source.dir, row.source.dir, paths);
    yield* validateAssets(row.folder, row.folder, paths);
  }
  yield* inspect(office, items, previous);
  return { paths: items.map(item => `${pluginFolder}/${item.id}`), deliver: () => deliver(office, items, previous) };
}, officeFailure);
