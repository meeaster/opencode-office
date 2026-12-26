// The settings an office last applied, read from disk. `office sync` publishes every selected
// package's resolved settings in one snapshot per office; a plugin, script or bridge reads its own
// package's entry here, without loading package definitions, evaluating office.ts or reading secrets.
// It imports only `effect` and Node built-ins and uses only erasable TypeScript, so Bun runs it as
// it is and a bundler takes it whole, leaving `effect` to the runtime that supplies it:
// `@office/core/sdk/applied-settings`. A plugin can run without platform services, so its
// file work is Node's, inside named Effects that need no services. Node won't strip types under
// node_modules, so a plain Node reader bundles it or runs `office settings get`.
import { lstatSync, readFileSync, realpathSync, watch } from "node:fs";
import type { WatchEventType } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { Cause, Effect, Option, Queue, Result, Schema, Stream } from "effect";

/**
 * The paths a delivered plugin bundle is bound to. `state` is the office's state directory, where
 * the retained generation lives under `assets`; `root` is the office folder. `sops`, `identity`,
 * `secretsDir` and `officeBin` let secrets readers and the office launcher work without patching the
 * plugin's source at build time.
 */
export type OfficeBinding = {
  readonly package: string;
  readonly state: string;
  readonly root: string;
  readonly assets: string;
  readonly sops: string;
  readonly identity: string;
  readonly secretsDir: string;
  readonly officeBin: string;
};

// Bundlers inject this name lexically; an unbound reader can also see a host global of the same name.
declare const __officeBinding: OfficeBinding | undefined;
const binding = typeof __officeBinding === "object" ? __officeBinding : undefined;

function validAssets(assets: string): boolean {
  return typeof assets === "string" && !isAbsolute(assets) && !/[\\\0]/.test(assets) &&
    assets.split("/").every(part => part !== "" && part !== "." && part !== "..");
}

export { readDesired, readSynced } from "./inspection.ts";

/** Where an office keeps its applied settings, relative to the office's folder. Never committed. */
export const appliedSettingsPath = ".office/runtime/settings.json";

/** One package's applied settings: its settings checked against its schema, with defaults applied. */
export type AppliedSettings = Schema.JsonObject;

/**
 * Why a read failed: no snapshot yet, a snapshot that isn't one, no entry for the package, a
 * snapshot reached through a link (`.office`, `.office/runtime` or the file itself), which could
 * be another office's, or a snapshot the system won't let it read.
 */
export const AppliedSettingsProblem = Schema.Literals(["missing-snapshot", "malformed-snapshot", "missing-package", "redirected-snapshot", "unreadable-snapshot"]);

export type AppliedSettingsProblem = typeof AppliedSettingsProblem.Type;

export class AppliedSettingsError extends Schema.TaggedError<AppliedSettingsError>()("AppliedSettingsError", {
  problem: AppliedSettingsProblem,
  /** The snapshot's absolute path. */
  path: Schema.String,
  message: Schema.String,
}) {}

/** A watch that ended: its folder couldn't be watched, or the watcher failed. */
export class AppliedSettingsWatchError extends Schema.TaggedError<AppliedSettingsWatchError>()("AppliedSettingsWatchError", {
  /** The watched folder's path. */
  path: Schema.String,
  message: Schema.String,
}) {}

/** A package folder with no office binding, or one that can't be resolved. */
export class PackageFolderError extends Schema.TaggedError<PackageFolderError>()("PackageFolderError", {
  /** The path that was read. */
  path: Schema.String,
  message: Schema.String,
}) {}

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

const errorCode = (error: unknown) => error instanceof Error && "code" in error ? error.code : undefined;

const unreadable = (path: string, error: unknown) => new AppliedSettingsError({ problem: "unreadable-snapshot", path, message: `${path} can't be read: ${errorMessage(error)}` });

/**
 * The snapshot of the office in `officeRoot`, absolute. In a delivered plugin the snapshot is the
 * one retained for that plugin under its binding; otherwise it is the office's own. Fails with
 * `redirected-snapshot` when `.office` or `.office/runtime` is there but isn't a real folder, or
 * the snapshot isn't a regular file: the snapshot is only ever read or written in the office's own
 * folders.
 */
export const appliedSettingsFile = Effect.fn("AppliedSettings.appliedSettingsFile")(function* (officeRoot: string) {
  const root = binding ? binding.state : resolve(officeRoot);
  if (binding && !validAssets(binding.assets)) {
    return yield* new AppliedSettingsError({ problem: "redirected-snapshot", path: root, message: "Bound assets must be a normalized relative path inside the office" });
  }
  const parts = (binding ? `${binding.assets}/settings.json` : appliedSettingsPath).split("/");
  const file = join(root, ...parts);
  let path = root;
  for (const part of parts) {
    path = join(path, part);
    const wanted = path === file ? "file" : "folder";
    const info = yield* Effect.try({ try: () => lstatSync(path, { throwIfNoEntry: false }), catch: error => unreadable(file, error) });

    if (info !== undefined && !(wanted === "folder" ? info.isDirectory() : info.isFile())) {
      return yield* new AppliedSettingsError({ problem: "redirected-snapshot", path: file, message: `${path} is a link or not a ${wanted === "folder" ? "folder" : "regular file"}, so the office's applied settings aren't read or written through it; move it aside and run office sync` });
    }
  }

  return file;
});

function isObject(value: Schema.Json): value is Schema.JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * JSON text for settings with every object's keys sorted, so equal settings give equal text
 * whatever order their keys were in; arrays keep their order, and numbers are compared as JSON
 * writes them (`-0` is `0`). Throws for a number JSON can't hold. Never changes `value`.
 */
export function canonicalJson(value: Schema.Json, indent?: number): string {
  return JSON.stringify(value, (_key, item: Schema.Json) => {
    if (typeof item === "number" && !Number.isFinite(item)) {
      throw new RangeError("a number JSON can't hold");
    }

    return isObject(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item;
  }, indent);
}

const decodeJson = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Unknown));
const decodeDocument = Schema.decodeUnknownResult(Schema.Struct({ packages: Schema.Record(Schema.String, Schema.Unknown) }));
const isEntry = Schema.is(Schema.Record(Schema.String, Schema.Unknown));
const decodeEntry = Schema.decodeUnknownResult(Schema.Record(Schema.String, Schema.Json));

/** Every package's entry in a snapshot's text, or `malformed-snapshot` for text that isn't one. */
export function parseAppliedSnapshot(text: string, path: string): Result.Result<Map<string, AppliedSettings>, AppliedSettingsError> {
  const malformed = (why: string) => Result.fail(new AppliedSettingsError({ problem: "malformed-snapshot", path, message: `${path} is malformed: ${why}; run office sync to publish it again` }));
  // The parser's message quotes the text, which holds other packages' settings: it isn't repeated.
  const json = decodeJson(text);

  if (Result.isFailure(json)) {
    return malformed("it isn't JSON");
  }
  const document = decodeDocument(json.success);

  if (Result.isFailure(document)) {
    return malformed(`it must be an object with a "packages" object`);
  }
  const packages = new Map<string, AppliedSettings>();

  for (const [name, settings] of Object.entries(document.success.packages)) {
    if (!isEntry(settings)) {
      return malformed(`package ${name}'s settings must be an object`);
    }
    // Parsed JSON can only fail as JSON by a number too large for it, such as 1e999.
    const entry = decodeEntry(settings);

    if (Result.isFailure(entry)) {
      return malformed(`package ${name}'s settings hold a number too large for JSON`);
    }
    packages.set(name, entry.success);
  }

  return Result.succeed(packages);
}

const readSnapshotAt = Effect.fnUntraced(function* (path: string) {
  const text = yield* Effect.try({
    try: () => readFileSync(path, "utf8"),
    catch: error => errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR"
      ? new AppliedSettingsError({ problem: "missing-snapshot", path, message: `no applied settings at ${path}; office sync publishes them once every selected package loads` })
      : unreadable(path, error),
  });

  return { path, packages: yield* Effect.fromResult(parseAppliedSnapshot(text, path)) };
});

const readSnapshot = Effect.fnUntraced(function* (officeRoot: string) {
  return yield* readSnapshotAt(yield* appliedSettingsFile(officeRoot));
});

const settingsOf = Effect.fnUntraced(function* (path: string, packages: Map<string, AppliedSettings>, packageName: string) {
  const settings = packages.get(packageName);

  if (settings === undefined) {
    return yield* new AppliedSettingsError({ problem: "missing-package", path, message: `${path} has no settings for package ${packageName}: the office's last complete sync didn't select it` });
  }

  return settings;
});

/** Every package's applied settings in the office in `officeRoot`. Fails with `missing-snapshot` before the office's first complete sync. */
export const readAppliedSnapshot = Effect.fn("AppliedSettings.readAppliedSnapshot")(function* (officeRoot: string) {
  return (yield* readSnapshot(officeRoot)).packages;
});

/** One package's applied settings in the office in `officeRoot`. Fails with `missing-package` when the last complete sync didn't select it. */
export const readAppliedSettings = Effect.fn("AppliedSettings.readAppliedSettings")(function* (officeRoot: string, packageName: string) {
  const { path, packages } = yield* readSnapshot(officeRoot);

  return yield* settingsOf(path, packages, packageName);
});

/**
 * One package's applied settings decoded with `schema`, such as the plugin's own
 * `Schema.Struct` of the settings it uses: keys it doesn't name are ignored, and settings that
 * don't match it fail with the `Schema.SchemaError` naming every mismatch.
 */
export const readAppliedSettingsAs = <A>(officeRoot: string, packageName: string, schema: Schema.Decoder<A>): Effect.Effect<A, AppliedSettingsError | Schema.SchemaError> =>
  readAppliedSettings(officeRoot, packageName).pipe(
    Effect.flatMap(settings => Schema.decodeUnknownEffect(schema)(settings, { errors: "all" })),
    Effect.withSpan("AppliedSettings.readAppliedSettingsAs"),
  );

/** One package's applied settings in the snapshot JSON file at `path`, decoded with `schema`. */
export const readAppliedSettingsAtAs = <A>(path: string, packageName: string, schema: Schema.Decoder<A>): Effect.Effect<A, AppliedSettingsError | Schema.SchemaError> =>
  Effect.gen(function* () {
    const { packages } = yield* readSnapshotAt(path);
    const settings = yield* settingsOf(path, packages, packageName);

    return yield* Schema.decodeUnknownEffect(schema)(settings, { errors: "all" });
  }).pipe(Effect.withSpan("AppliedSettings.readAppliedSettingsAtAs"));

/**
 * The office a delivered plugin belongs to: the office folder in its binding. A source plugin has
 * no binding and isn't read this way.
 */
export const officeRootOf = Effect.fn("AppliedSettings.officeRootOf")(function* (packageDir: string) {
  if (!binding) {
    return yield* new PackageFolderError({ path: packageDir, message: `${packageDir} has no office binding; deliver the plugin through office.opencode.bundles` });
  }

  return binding.root;
});

/** A bound plugin reads its retained assets under its generation. */
export const packageFolderOf = Effect.fn("AppliedSettings.packageFolderOf")(function* (pluginDir: string, packageName: string) {
  if (!binding) {
    return yield* new PackageFolderError({ path: pluginDir, message: `${pluginDir} has no office binding; package folders are only available in a delivered plugin` });
  }
  if (!validAssets(binding.assets)) {
    return yield* new PackageFolderError({ path: binding.root, message: "Bound assets must be a normalized relative path inside the office" });
  }
  const path = join(binding.state, binding.assets, "package");
  if (binding.package !== packageName || !lstatSync(path, { throwIfNoEntry: false })?.isDirectory() || realpathSync(path) !== path) {
    return yield* new PackageFolderError({ path, message: `no bound assets for package ${packageName} at ${path}; run office sync` });
  }

  return path;
});

/** The office containing a caller's location: the bound office when the location is inside it. */
export const officeRootAt = (location: string): Effect.Effect<Option.Option<string>> => Effect.sync(() => {
  if (!binding) {
    return Option.none<string>();
  }
  const root = resolve(binding.root);
  for (let dir = resolve(location); ; dir = dirname(dir)) {
    if (dir === root) {
      return Option.some(binding.root);
    }

    if (dirname(dir) === dir) {
      return Option.none<string>();
    }
  }
}).pipe(Effect.withSpan("AppliedSettings.officeRootAt"));

/**
 * One element when the watch starts, then one for each event in `folder` that `wanted` keeps.
 * The watcher is opened when the stream starts and closed with its scope; it fails, ending the
 * stream, when the folder can't be watched or the watcher fails.
 */
function folderEvents(folder: string, purpose: string, wanted: (event: WatchEventType, name: string | null) => boolean): Stream.Stream<void, AppliedSettingsWatchError> {
  return Stream.callback<void, AppliedSettingsWatchError>(queue =>
    Effect.acquireRelease(
      Effect.try({
        try: () => {
          const watcher = watch(folder, (event, name) => {
            if (wanted(event, name)) {
              Queue.offerUnsafe(queue, undefined);
            }
          });

          watcher.on("error", error => Queue.failCauseUnsafe(queue, Cause.fail(new AppliedSettingsWatchError({ path: folder, message: `the watch of ${folder} for ${purpose} failed: ${error.message}` }))));
          Queue.offerUnsafe(queue, undefined);

          return watcher;
        },
        catch: error => new AppliedSettingsWatchError({ path: folder, message: `can't watch ${folder} for ${purpose}: ${errorMessage(error)}; office sync makes it` }),
      }),
      watcher => Effect.sync(() => watcher.close()),
    ));
}

/**
 * Delivered plugins are bound to one retained package folder; a replacement arrives as a new
 * plugin load, so there is nothing to watch.
 */
export function watchPackageFolder(_officeRoot: string, _packageName: string): Stream.Stream<void, AppliedSettingsWatchError> {
  return Stream.empty;
}

/**
 * Watches one package's applied settings: the snapshot's folder, `.office/runtime/`, which sync
 * makes before it links any plugin, so a replacement by rename is seen. It starts watching before
 * it reads, so no sync is missed between the two. Its first element is that read; then one each
 * time the entry differs from the last one read: a sync that applies it for the first time, or
 * changes it. Another package's change, or the same values written again, emits nothing.
 *
 * A failed read, at the start too, is an element, a `Result` failure, and doesn't end the watch
 * or replace the last settings, so an entry that comes back unchanged emits nothing either: a
 * plugin keeps serving its last good value. The stream fails, and ends, only when the folder
 * can't be watched, or is reached through a link (refused before watching, since it would report
 * another office's writes). It never writes. Its watcher closes with the stream's scope.
 *
 * A bound plugin reads its retained snapshot once; `watchAppliedSettingsAs` decodes each entry
 * with the plugin's own schema.
 */
export function watchAppliedSettings(officeRoot: string, packageName: string): Stream.Stream<Result.Result<AppliedSettings, AppliedSettingsError>, AppliedSettingsError | AppliedSettingsWatchError> {
  const folder = dirname(join(resolve(officeRoot), appliedSettingsPath));
  const read = Effect.result(readAppliedSettings(officeRoot, packageName));
  if (binding) {
    return Stream.fromEffect(read);
  }

  return Stream.unwrap(Effect.gen(function* () {
    yield* appliedSettingsFile(officeRoot);

    return folderEvents(folder, `package ${packageName}'s applied settings`, (_event, name) => name === null || name === basename(appliedSettingsPath)).pipe(
      Stream.mapEffect(() => read),
      Stream.mapAccum((): string | undefined => undefined, (last, result): readonly [string | undefined, ReadonlyArray<Result.Result<AppliedSettings, AppliedSettingsError>>] => {
        if (Result.isFailure(result)) {
          return [last, [result]];
        }
        const text = canonicalJson(result.success);

        return text === last ? [last, []] : [text, [result]];
      }),
    );
  }));
}

/**
 * `watchAppliedSettings` with each entry decoded with `schema`, as `readAppliedSettingsAs` decodes
 * it: keys the schema doesn't name are ignored, and an entry that doesn't match fails with the
 * `Schema.SchemaError` naming every mismatch. Its elements are the watch's: the read at its start,
 * then one each time the entry differs, compared before decoding. A failed read or decode is an
 * element, a `Result` failure, which doesn't end the watch: log it and keep the last good settings.
 */
export function watchAppliedSettingsAs<A>(officeRoot: string, packageName: string, schema: Schema.Decoder<A>): Stream.Stream<Result.Result<A, AppliedSettingsError | Schema.SchemaError>, AppliedSettingsError | AppliedSettingsWatchError> {
  const decode = Schema.decodeUnknownResult(schema, { errors: "all" });

  return watchAppliedSettings(officeRoot, packageName).pipe(Stream.map(Result.flatMap(settings => decode(settings))));
}
