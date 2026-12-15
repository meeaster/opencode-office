// Executor's installed apps and its catalog: which catalog apps to install, installing them, and
// adopting one's source into the office as `executor-apps/<id>/`.
import { dirname, join } from "node:path";

import { Effect, FileSystem, Predicate, Schema } from "effect";
import { PackageError } from "@office/core/sdk";
import type { ExecutorAccess } from "@office/core/sdk";
import { adoptionMarker, openDecodeOptions } from "./inventory.ts";
import type { AppFolder } from "./inventory.ts";
import { rootFolder } from "./session.ts";

const Optional = <S extends Schema.Top>(schema: S) => Schema.optionalKey(Schema.NullOr(schema));

/** An installed app, with the fields office reads. */
export const ExecutorApp = Schema.Struct({
  id: Schema.String,
  slug: Schema.String,
  copiedFrom: Optional(Schema.Struct({ name: Optional(Schema.String) })),
  activeVersion: Optional(Schema.String),
  requirements: Optional(Schema.Struct({
    accounts: Optional(Schema.Record(Schema.String, Schema.Struct({ scope: Optional(Schema.String), provider: Optional(Schema.String) }))),
  })),
});

export type ExecutorApp = typeof ExecutorApp.Type;

/** A file of an app's source as Executor returns it: its text, its base64 bytes, or a Git blob's ID and size. */
export const SourceFile = Schema.Struct({
  path: Schema.String,
  content: Optional(Schema.String),
  encoding: Optional(Schema.String),
  object: Optional(Schema.String),
  size: Optional(Schema.Number),
});

export type SourceFile = typeof SourceFile.Type;

/** A response that isn't what Executor's API documents, named by its request. */
export const unexpected = (what: string) => new PackageError({ message: `Executor: unexpected response for ${what}` });

/**
 * Executor's answer to `method path`, decoded with `schema`: an answer that doesn't fit fails as
 * unexpected, a field office doesn't read is dropped.
 */
export const requestAs = <S extends Schema.Decoder<unknown>>(schema: S) =>
  (executor: ExecutorAccess, method: string, path: string, body?: Parameters<ExecutorAccess["request"]>[2]) =>
    executor.request(method, path, body).pipe(
      Effect.flatMap(answer => Schema.decodeUnknownEffect(schema)(answer, openDecodeOptions).pipe(Effect.mapError(() => unexpected(path)))),
    );

const Apps = Schema.Array(ExecutorApp);

const getApps = requestAs(Apps);

const getApp = requestAs(ExecutorApp);

const getRelease = requestAs(Schema.Struct({ version: Schema.String }));

const getContext = requestAs(Schema.Struct({ organization: Schema.NonEmptyString }));

const getCatalog = requestAs(Schema.Array(Schema.Struct({ id: Schema.String, package: Schema.String })));

const getSource = requestAs(Schema.Struct({ files: Schema.Array(Schema.Unknown) }));

/** The `apps` framework version Executor serves. */
export const frameworkVersion = Effect.fn("executor.frameworkVersion")(function* (executor: ExecutorAccess, base: string) {
  return (yield* getRelease(executor, "GET", `${base}/framework/release`)).version;
});

/** The organization path every app request is under. */
export const organizationPath = Effect.fn("executor.organizationPath")(function* (executor: ExecutorAccess) {
  return `/api/organizations/${(yield* getContext(executor, "GET", "/api/context")).organization}`;
});

export const installedApps = Effect.fn("executor.installedApps")(function* (executor: ExecutorAccess, base: string) {
  return [...yield* getApps(executor, "GET", `${base}/apps`)];
});

export type CatalogItem = { id: string; pkg: string; existing: ExecutorApp | undefined };

/** Plans every listed catalog app before installing any; a same-name app isn't proof of its origin. */
export const catalogPlan = Effect.fn("executor.catalogPlan")(function* (executor: ExecutorAccess, base: string, ids: ReadonlyArray<string>, apps: ReadonlyArray<ExecutorApp>, folders: ReadonlyArray<AppFolder>) {
  for (const id of ids) {
    if (folders.some(folder => folder.slug === id && !folder.adopted)) {
      return yield* new PackageError({ message: `catalog app ${id} conflicts with a local app folder; rename one of them` });
    }
  }

  return yield* Effect.forEach(ids, id => Effect.gen(function* () {
    const entries = yield* getCatalog(executor, "GET", `${base}/catalog?search=${encodeURIComponent(id)}&limit=100`);
    const item = entries.find(candidate => candidate.id === id);

    if (!item) {
      return yield* new PackageError({ message: `Executor catalog has no exact entry ${id}; check the ID and that the catalog is enabled` });
    }

    const existing = apps.find(app => app.slug === id);

    if (existing && existing.copiedFrom?.name !== item.package) {
      return yield* new PackageError({ message: `Executor app ${id} exists but is not from ${item.package}` });
    }

    const planned: CatalogItem = { id, pkg: item.package, existing };

    return planned;
  }), { concurrency: "unbounded" });
});

/** Installs each planned app that isn't there yet, adding it to `apps`; succeeds with what it did. */
export const installMissing = Effect.fn("executor.installMissing")(function* (executor: ExecutorAccess, base: string, plan: ReadonlyArray<CatalogItem>, apps: Array<ExecutorApp>) {
  const lines: Array<string> = [];

  for (const { id, pkg, existing } of plan) {
    if (existing) {
      continue;
    }
    const app = yield* getApp(executor, "POST", `${base}/apps/install`, { entry: id, name: id });

    if (app.slug !== id || app.copiedFrom?.name !== pkg) {
      return yield* new PackageError({ message: `Executor installed ${app.slug} instead of the expected ${id} from ${pkg}; inspect the apps before retrying` });
    }

    apps.push(app);
    lines.push(`installed catalog app ${id} (${app.id})`);
  }

  return lines;
});

const reservedParts = new Set(["", ".", "..", ".git", "node_modules", adoptionMarker]);

type WorkspaceFile = { path: string; content: string; encoding?: "base64" };

/** One file of an app's source as adoption writes it: a plain relative path, and its bytes. */
function workspaceFile(id: string, file: unknown): Effect.Effect<WorkspaceFile, PackageError> {
  if (!Predicate.isObject(file)) {
    return Effect.fail(unexpected(`${id}'s source`));
  }
  const path = "path" in file ? file.path : undefined;
  const content = "content" in file ? file.content : undefined;
  const encoding = "encoding" in file ? file.encoding : undefined;

  if (typeof path !== "string" || path.includes("\\") || path.includes("\0") || path.split("/").some(part => reservedParts.has(part))) {
    return Effect.fail(new PackageError({ message: `${id}: invalid app source path ${JSON.stringify(path)}` }));
  }

  if (typeof content !== "string") {
    return Effect.fail(new PackageError({ message: `${id}: source bytes unavailable; clone the app from Executor instead` }));
  }

  if (encoding === undefined) {
    return Effect.succeed({ path, content });
  }

  if (encoding !== "base64") {
    return Effect.fail(new PackageError({ message: `${id}: unknown encoding for ${path}` }));
  }

  return Effect.succeed({ path, content, encoding });
}

/**
 * Copies installed catalog app `id`'s source into `executor-apps/<id>/` with the adoption marker,
 * never over an existing folder and never leaving a partial copy. Succeeds with what it did.
 */
export const adoptCatalog = Effect.fn("executor.adoptCatalog")(function* (officeDir: string, catalogApps: ReadonlyArray<string>, id: string, executor: ExecutorAccess, folders: ReadonlyArray<AppFolder>) {
  const fs = yield* FileSystem.FileSystem;

  if (!catalogApps.includes(id)) {
    return yield* new PackageError({ message: `list ${id} in the executor package's catalog_apps setting in office.ts first` });
  }

  const base = yield* organizationPath(executor);
  const [item] = yield* catalogPlan(executor, base, [id], yield* installedApps(executor, base), folders);
  const app = item.existing;

  if (!app) {
    return yield* new PackageError({ message: `catalog app ${id} isn't installed; run office apps deploy first` });
  }

  const parent = join(officeDir, rootFolder);
  const dir = join(parent, id);

  if (yield* fs.exists(dir)) {
    return yield* new PackageError({ message: `${dir} already exists; adoption will not overwrite it` });
  }

  const source = yield* getSource(executor, "GET", `${base}/apps/${app.id}/source`);
  const files = yield* Effect.forEach(source.files, file => workspaceFile(id, file));

  if (!["package.json", "index.ts"].every(name => files.some(file => file.path === name))) {
    return yield* new PackageError({ message: `${id}: source needs package.json and index.ts` });
  }

  yield* fs.makeDirectory(parent, { recursive: true });

  if ((yield* fs.realPath(parent)) !== join(yield* fs.realPath(officeDir), rootFolder)) {
    return yield* new PackageError({ message: `${parent} must not be a symlink` });
  }
  yield* fs.makeDirectory(dir);

  yield* Effect.gen(function* () {
    for (const file of files) {
      const target = join(dir, file.path);

      yield* fs.makeDirectory(dirname(target), { recursive: true });

      if (file.encoding === "base64") {
        yield* fs.writeFile(target, Buffer.from(file.content, "base64"), { flag: "wx" });
      } else {
        yield* fs.writeFileString(target, file.content, { flag: "wx" });
      }
    }

    yield* fs.writeFileString(join(dir, adoptionMarker), `${id}\n`);
  }).pipe(Effect.onError(() => Effect.ignore(fs.remove(dir, { recursive: true, force: true }))));

  return `adopted ${id} (${app.id}) into ${rootFolder}/${id}; commit its source and use office apps deploy after editing`;
});
