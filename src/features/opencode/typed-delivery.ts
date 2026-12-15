import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Effect, FileSystem, Schema } from "effect";
import { canonicalJson } from "../../../sdk/applied-settings.ts";
import type { Gathered, GatheredPackage } from "../../gather.ts";
import { sha256 } from "../../lib/hash.ts";
import { renameNoReplace } from "../../lib/no-replace.ts";
import type { Office } from "../../office.ts";
import { OfficeError } from "../../office-error.ts";
import { digestFiles, treeFiles } from "../../typed-publication/inputs.ts";
import type { StagedPackage } from "../../typed-publication/stage.ts";
import { validateAssets } from "./assets.ts";
import { bundlePackagePlugin, deliveredDifferences, readBundleRecords, recordCurrent, writeBundleRecords } from "./bundles.ts";
import type { BundleRecord } from "./bundles.ts";
import { requirePluginDestination } from "./delivery.ts";
import { officeFailure, readText, typeAt } from "./files.ts";
import { copyFolder, pluginFolder, readCopies, writeCopies } from "./ownership.ts";

const pluginAssets = (id: string, digest: string) => join(".office/runtime/plugins", id, digest);
const error = (message: string) => new OfficeError({ message });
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
  const files = yield* treeFiles(path);
  if (validate) {
    for (const file of files) {
      if (/^package\/skills\/[^/]+\/SKILL\.md$/.test(file.path)) {
        yield* validateSkill(join(path, file.path));
      }
    }
  }
  return yield* digestFiles(path, files);
});

const candidate = Effect.fnUntraced(function* (office: Office, staging: string, pkg: GatheredPackage, source: string, previous: BundleRecord | undefined, resolution: string, staged: StagedPackage) {
  const { entry: { name: id }, kind, settings } = pkg;
  const prefix = kind === "built-in" ? "office.core." : kind === "local" ? `office.${office.name}.` : "";
  const fs = yield* FileSystem.FileSystem;
  const assets = join(staging, "plugin-assets", id);
  const entries = join(staging, "plugins", id);
  const text = canonicalJson({ packages: { [id]: settings } });
  const target = join(office.dir, pluginFolder, id);
  const key = sha256(JSON.stringify([resolution, id, prefix, staged.digest, text]));
  if (previous?.binding?.key === key && (yield* typeAt(target)) === "Directory" && (yield* recordCurrent(office.dir, source, previous))) {
    const retained = join(office.dir, pluginAssets(id, previous.binding.digest));
    if (yield* typeAt(retained)) {
      return { id, assets: undefined, content: previous.binding.content, target, entries: undefined, record: previous, retained };
    }
  }
  yield* fs.makeDirectory(assets, { recursive: true });
  yield* fs.copy(staged.folder, join(assets, "package"), { overwrite: false });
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

const retained = Effect.fnUntraced(function* (office: Office, item: Candidate) {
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

const receipts = Effect.fnUntraced(function* (office: Office) {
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

const inspect = Effect.fnUntraced(function* (office: Office, items: Array<Candidate>, previous: Receipts) {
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

const deliver = Effect.fn("opencode.deliverPreparedPlugins")(function* (office: Office, items: Array<Candidate>, previous: Receipts) {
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

/** Run after stagePackages: bundle from the install graph, retain assets from the filtered staging copy. */
export const preparePlugins = Effect.fn("opencode.preparePlugins")(function* (office: Office, gathered: Pick<Gathered, "packages" | "assets" | "complete">, stagingDir: string, staged: ReadonlyArray<StagedPackage>, resolution: string) {
  if (!gathered.complete) {
    return yield* error("cannot prepare plugins from an incomplete gathering");
  }
  const previous = yield* receipts(office);
  const items: Array<Candidate> = [];
  for (const [id, paths] of gathered.assets) {
    const pkg = gathered.packages.find(item => item.entry.name === id);
    const delivery = staged.find(item => item.id === id);
    if (!pkg || !delivery) {
      return yield* error(`no package for OpenCode registration ${id}`);
    }
    yield* validateAssets(pkg.dir, pkg.dir, paths);
    yield* validateAssets(stagingDir, join(stagingDir, "packages", id), paths);
    if (paths.server) {
      if (office.plugins.some(plugin => plugin.name === id)) {
        return yield* error(`package ${id}: plugin conflicts with a configured clone`);
      }
      items.push(yield* candidate(office, stagingDir, pkg, join(pkg.dir, paths.server), previous.records.get(id), resolution, delivery));
    }
  }
  yield* inspect(office, items, previous);
  return { paths: items.map(item => `${pluginFolder}/${item.id}`), deliver: () => deliver(office, items, previous) };
}, officeFailure);
