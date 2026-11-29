// The office's Executor app sources: its own `executor-apps/<slug>/` and the folders packages
// contribute through the apps registry. Everything here reads files only, so deploy, adopt and
// check reject a bad inventory before their first request to Executor.
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import { Effect, FileSystem, Schema } from "effect";
import { type Entry, PackageError, type SettingValue } from "@office/sdk";
import type { App } from "./handles.ts";

/** The file that marks a root app folder as an adopted catalog app's source. */
export const adoptionMarker = ".office-catalog";

/** The office's own app sources. */
export const rootFolder = "executor-apps";

// Executor derives its slug from the name, collapsing punctuation and reserving tool roots.
const reservedSlugs = new Set(["search", "constructor", "prototype", "then"]);

/**
 * An app's source folder. `contributor` is the package that offers it, whose folder is read-only:
 * deploy sends its files with the served `apps` version and a generated `package.ts`.
 */
export type AppFolder = {
  slug: string;
  dir: string;
  /** Office-relative, for messages. */
  where: string;
  adopted: boolean;
  contributor?: { name: string; settings: Readonly<Record<string, SettingValue>> };
};

/** The office's own app folders by name: each folder of `executor-apps/` holding a `package.json`. */
export const rootAppNames = Effect.fn("executor.rootAppNames")(function* (officeDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const dir = join(officeDir, rootFolder);

  if (!(yield* fs.exists(dir))) return [];
  const names: string[] = [];

  for (const entry of yield* fs.readDirectoryEntries(dir)) {
    if (entry.type === "Directory" && (yield* fs.exists(join(dir, entry.name, "package.json")))) names.push(entry.name);
  }

  return names;
});

const rootFolders = Effect.fnUntraced(function* (officeDir: string, catalogApps: readonly string[]) {
  const fs = yield* FileSystem.FileSystem;
  const folders: AppFolder[] = [];

  for (const slug of yield* rootAppNames(officeDir)) {
    const where = `${rootFolder}/${slug}`;
    const marker = join(officeDir, where, adoptionMarker);
    const adopted = yield* fs.exists(marker);

    if (adopted && (!catalogApps.includes(slug) || (yield* fs.readFileString(marker)).trim() !== slug)) {
      return yield* new PackageError({ message: `${marker}: an adopted Executor app must be in ${rootFolder}/<catalog-id> and listed in the executor package's catalog_apps setting` });
    }

    folders.push({ slug, dir: join(officeDir, where), where, adopted });
  }

  return folders;
});

/** A contribution's folder: fails naming the package and path when it is outside its package or has no package.json. */
export const contributedFolder = Effect.fn("executor.contributedFolder")(function* (officeDir: string, entry: Entry<App>) {
  const fs = yield* FileSystem.FileSystem;
  const { directory } = entry.value;
  const dir = resolve(entry.folder, directory);
  const where = relative(officeDir, join(entry.root, directory));
  const inside = (base: string, path: string) => path.startsWith(`${base}${sep}`);
  const outside = new PackageError({ message: `package ${entry.owner}: its Executor app ${directory} is outside the package` });

  if (isAbsolute(directory) || !inside(resolve(entry.folder), dir)) return yield* outside;

  if (!(yield* fs.exists(join(dir, "package.json")))) return yield* new PackageError({ message: `package ${entry.owner}: its Executor app ${directory} has no package.json` });

  // A link inside the package can still lead out of it.
  if (!inside(yield* fs.realPath(entry.folder), yield* fs.realPath(dir))) return yield* outside;

  const folder: AppFolder = { slug: entry.namespace, dir, where, adopted: false, contributor: { name: entry.owner, settings: entry.settings } };

  return folder;
});

/**
 * Every app source, the office's first: fails naming the package and path of a contribution
 * outside its package or without `package.json`, and both sources of a slug two of them claim.
 */
export const appFolders = Effect.fn("executor.appFolders")(function* (officeDir: string, catalogApps: readonly string[], entries: readonly Entry<App>[]) {
  const folders = [...yield* rootFolders(officeDir, catalogApps)];

  for (const entry of entries) folders.push(yield* contributedFolder(officeDir, entry));
  const seen = new Map<string, string>();

  for (const folder of folders) {
    if (folder.slug.length > 63 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(folder.slug) || reservedSlugs.has(folder.slug)) {
      return yield* new PackageError({ message: `${folder.where}: ${folder.slug} is not an Executor slug; use up to 63 lowercase letters or digits joined by single hyphens, and avoid ${[...reservedSlugs].join(", ")}` });
    }

    const other = seen.get(folder.slug);

    if (other !== undefined) return yield* new PackageError({ message: `${folder.where} and ${other} both deploy the Executor app ${folder.slug}; rename one of them` });

    seen.set(folder.slug, folder.where);
  }

  return folders;
});

/** An app folder's package.json, with only the fields office reads; other fields are left out. */
const AppManifest = Schema.Struct({
  description: Schema.optionalKey(Schema.String),
  dependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  executor: Schema.optionalKey(Schema.Struct({ title: Schema.optionalKey(Schema.String) })),
});

export type AppManifest = typeof AppManifest.Type;

/** How a document another program wrote decodes: every issue reported, undeclared keys dropped. */
export const openDecodeOptions = { errors: "all" } as const;

const decodeManifest = Schema.decodeUnknownEffect(Schema.fromJsonString(AppManifest));

export const readManifest = Effect.fn("executor.readManifest")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = join(dir, "package.json");
  const text = yield* fs.readFileString(path);

  return yield* decodeManifest(text, openDecodeOptions).pipe(Effect.mapError(error => new PackageError({ message: `${path}: ${error.message}` })));
});
