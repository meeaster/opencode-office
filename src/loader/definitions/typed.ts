import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect, FileSystem, Predicate, Result, Schema } from "effect";

import type { PackageSource } from "../../../sdk/index.ts";
import { markedAccess, markedDefinition } from "../../../sdk/mark.ts";
import { matchesDeclaration } from "../../../sdk/selection.ts";
import type { SelectedPackage } from "../../../sdk/selection.ts";
import type { Office } from "../../office.ts";
import { OfficeError } from "../../office.ts";
import { decode } from "../../parse.ts";
import { core } from "../../project/policy.ts";
import { parseManifest } from "../sources/manifest-schema.ts";
import { effectDefinition } from "./effect-definition.ts";
import { importIntegrations } from "./integrations.ts";
import { sdkDefault } from "./sdk.ts";

type Collection = { name: string; folder: string; commit?: string };
const errorAt = (where: string) => (cause: unknown) => new OfficeError({ message: `${where}: ${cause instanceof Error ? cause.message : String(cause)}` });

export const sameEffect = Effect.fn("typed.sameEffect")(function* (path: string) {
  const matches = yield* Effect.tryPromise({
    try: async () => {
      const module: unknown = await import(await Bun.resolve("effect", dirname(path)));
      return Predicate.hasProperty(module, "Effect") && Predicate.hasProperty(module.Effect, "gen") && module.Effect.gen === Effect.gen;
    },
    catch: errorAt(path),
  });
  if (!matches) {
    return yield* new OfficeError({ message: `${path}: foreign Effect; use the project's effect peer` });
  }
});

const Sources = Schema.Array(Schema.Struct({
  name: Schema.NonEmptyString,
  url: Schema.NonEmptyString,
  access: Schema.Literals(["read", "read-write"]),
}));

const accessFor = Effect.fnUntraced(function* (item: SelectedPackage, path: string) {
  const access = yield* Effect.tryPromise({ try: async () => sdkDefault(await import(path), markedAccess), catch: errorAt(path) });
  if (!access) {
    return yield* new OfficeError({ message: `${path}: expected Package.access from this SDK` });
  }
  const sources = decode(Sources, yield* Effect.try({ try: () => access(structuredClone(item.settings)), catch: errorAt(path) }));
  if (Result.isFailure(sources)) {
    return yield* new OfficeError({ message: `${path}: ${sources.failure.join("; ")}` });
  }
  return sources.success.map(source => ({ ...source, owner: item.id }));
});

const contains = (dir: string, path: string) => path === dir || path.startsWith(`${dir}/`);

export const loadDeclarations = Effect.fn("typed.loadDeclarations")(function* (office: Office, packages: ReadonlyArray<SelectedPackage>, collections: ReadonlyArray<Collection>) {
  const fs = yield* FileSystem.FileSystem;
  const folders = new Map<string, string>();
  const namespaces = new Map<string, string>();
  const selected = new Map(office.packages.map(entry => [entry.name, entry]));

  return yield* Effect.forEach(packages, item => Effect.gen(function* () {
    const { id, metadata, definition, settings } = item;
    const entry = selected.get(id);
    const path = yield* Effect.try({ try: () => fileURLToPath(item.moduleURL), catch: errorAt(id) });
    const dir = dirname(path);
    const collection = collections.find(root => contains(root.folder, path));
    if (!entry || !collection || relative(collection.folder, path).split("/").includes("node_modules") || (yield* fs.realPath(path)) !== path) {
      return yield* new OfficeError({ message: `${id}: ${path} must be inside a directly installed collection` });
    }

    for (const [folder, other] of folders) {
      if (contains(folder, dir) || contains(dir, folder)) {
        return yield* new OfficeError({ message: `package folders overlap: ${other} (${folder}) and ${id} (${dir})` });
      }
    }
    folders.set(dir, id);
    yield* sameEffect(path);
    const loaded: unknown = yield* Effect.tryPromise({ try: () => import(path), catch: errorAt(path) });
    if (!matchesDeclaration(item, loaded) || !markedDefinition(definition)) {
      return yield* new OfficeError({ message: `${path}: expected one Package.declare export from this SDK` });
    }

    const parsed = yield* Effect.try({ try: () => parseManifest(id, effectDefinition(id, definition)), catch: errorAt(path) });
    if (Result.isFailure(parsed)) {
      return yield* new OfficeError({ message: `${path}: ${parsed.failure.join("; ")}` });
    }
    const manifest = parsed.success;
    if (Predicate.isTagged(manifest.settings, "MalformedSettings")) {
      return yield* new OfficeError({ message: `${path}: ${manifest.settings.problem}` });
    }
    const first = namespaces.get(manifest.namespace);
    if (first) {
      return yield* new OfficeError({ message: `namespace ${manifest.namespace} claimed by ${first} and ${id}` });
    }
    namespaces.set(manifest.namespace, id);

    const integrations = Object.entries(metadata.integrations ?? {}).map(([provider, module]) => ({ provider, module }));
    const enabled = integrations.filter(({ provider }) => selected.has(provider));
    for (const file of [...integrations.map(integration => integration.module), ...(metadata.access ? [metadata.access] : [])]) {
      const module = join(dir, file);
      if (!contains(dir, module) || file.split("/").includes("node_modules") || (yield* fs.realPath(module)) !== module || (yield* fs.stat(module)).type !== "File") {
        return yield* new OfficeError({ message: `${id}: ${file} must be a file inside ${dir}` });
      }
      if (file === metadata.access || enabled.some(integration => integration.module === file)) {
        yield* sameEffect(module);
      }
    }
    const access = metadata.access ? yield* accessFor(item, join(dir, metadata.access)) : [];
    const active = yield* importIntegrations(id, dir, enabled).pipe(Effect.mapError(errorAt(path)));
    const origin = { collection: collection.name, module: relative(collection.folder, path), revision: collection.commit };
    const kind = collection.name === core ? "built-in" as const : collection.commit ? "remote" as const : "local" as const;
    const source: PackageSource = collection.commit
      ? { kind: "git", collection: collection.name, dir, commit: collection.commit }
      : { kind: "workspace", collection: collection.name, dir };
    return { origin, access, installed: { entry, dir, source, kind, manifest, settings, integrations, active } };
  }));
});
