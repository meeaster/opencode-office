// Read native source declarations, never substitute variables or evaluate OpenCode's config.
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect, FileSystem, Result, Schema, SchemaGetter } from "effect";
import { OfficeError } from "../../office.ts";
import { decode, openDecodeOptions } from "../../parse.ts";
import { looseStruct } from "../../schema.ts";
import { exists, typeAt } from "./files.ts";

/** A plugin entry as its source: the source itself, `{ package, options }`, or V1's `[source, options]`. */
export const PluginSource = Schema.Union([
  Schema.String,
  looseStruct({ package: Schema.String }).pipe(Schema.decodeTo(Schema.String, { decode: SchemaGetter.transform(entry => entry.package), encode: SchemaGetter.transform(source => ({ package: source })) })),
  Schema.TupleWithRest(Schema.Tuple([Schema.String]), [Schema.Unknown]).pipe(Schema.decodeTo(Schema.String, { decode: SchemaGetter.transform(([source]) => source), encode: SchemaGetter.transform(source => [source] as const) })),
]);

const Plugins = Schema.Array(PluginSource.pipe(Schema.catchDecoding(() => Effect.succeedSome("")))).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed([])));
const Declaration = Schema.Struct({ plugin: Plugins, plugins: Plugins });

function within(root: string, path: string) {
  const part = relative(root, path);

  return !isAbsolute(part) && part !== ".." && !part.startsWith(`..${sep}`);
}

export type Source = { origin: string; description: string; identity?: string };

const configured = Effect.fnUntraced(function* (root: string, path: string, origin: string, spec: string) {
  const fs = yield* FileSystem.FileSystem;
  const npm = /^((?:@[\w.-]+\/)?[a-z0-9][\w.-]*)(?:@(?:[\d.~^*-]+|latest))?$/.exec(spec);

  // An apparent package name, path component or hostname can itself be a credential.
  // Use values for private comparisons only. The config path, field and index are the origin.
  if (npm) {
    return { origin, description: "configured package or ID", identity: `npm:${npm[1]}` } satisfies Source;
  }

  if (/^-?[\w.*-]+$/.test(spec) && (spec.startsWith("-") || spec.includes("*"))) {
    return { origin, description: "plugin control" } satisfies Source;
  }

  if (/^(?:git\+)?(?:https?|ssh):\/\//i.test(spec)) {
    return { origin, description: "configured remote source" } satisfies Source;
  }

  // A file URL that doesn't convert isn't an inspectable local file.
  const local = spec.startsWith("./") || spec.startsWith("../") || isAbsolute(spec) ? resolve(dirname(path), spec)
    : spec.startsWith("file://") ? Result.getOrUndefined(Result.try(() => fileURLToPath(spec))) : undefined;

  if (!local || /[?#{}\p{Cc}]/u.test(spec)) {
    return { origin, description: "configured source (details withheld)" } satisfies Source;
  }

  if (!within(root, local)) {
    return { origin, description: "configured external path (not inspected)" } satisfies Source;
  }

  const info = yield* statOption(local);

  if (info?.type !== "Directory") {
    return { origin, description: `configured local path (${info ? "not a plugin directory" : "missing"})` } satisfies Source;
  }

  return { origin, description: "configured local directory", identity: yield* fs.realPath(local) } satisfies Source;
});

/** What is at `path`, following links; undefined when nothing is. */
const statOption = (path: string) => Effect.flatMap(FileSystem.FileSystem, (fs) => fs.stat(path).pipe(
  Effect.map((info): FileSystem.File.Info | undefined => info),
  Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)),
));

export const configSources = Effect.fn("opencode.configSources")(function* (root: string, path: string, origin: string) {
  const fs = yield* FileSystem.FileSystem;

  if ((yield* typeAt(path)) === undefined) {
    return [];
  }

  const read = Effect.gen(function* () {
    if (!within(root, yield* fs.realPath(path)) || (yield* fs.stat(path)).type !== "File") {
      return [{ origin, description: "native config (not inspected)" }];
    }

    const declared = decode(Declaration, Bun.JSONC.parse(yield* fs.readFileString(path)), openDecodeOptions);

    if (Result.isFailure(declared)) {
      return undefined;
    }

    const sources: Array<Source> = [{ origin, description: "native config" }];

    for (const field of ["plugin", "plugins"] as const) {
      for (const [index, spec] of declared.success[field].entries()) {
        sources.push(yield* configured(root, path, `${origin}#${field}[${index}]`, spec));
      }
    }

    return sources;
  });

  // Parse and IO diagnostics can contain config values.
  const sources = yield* read.pipe(Effect.catchDefect(() => Effect.succeed(undefined)), Effect.orElseSucceed(() => undefined));

  return sources ?? [{ origin, description: "native config (unreadable; entries not inspected)" }];
});

/** Ordinary project discovery: all direct documents, then all .opencode directories.
 * Stop at the office; never interpret global/system config as an office source. */
export const projectDirectories = Effect.fn("opencode.projectDirectories")(function* (root: string, folder: string) {
  const fs = yield* FileSystem.FileSystem;

  if ((yield* statOption(folder))?.type !== "Directory") {
    return yield* new OfficeError({ message: "inspect requires an existing folder" });
  }

  const current = yield* fs.realPath(folder);

  if (!within(root, current)) {
    return yield* new OfficeError({ message: "inspect folder must be inside the selected office" });
  }

  const dirs = [current];

  while (dirs[0] !== root) {
    dirs.unshift(dirname(dirs[0]));
  }

  return dirs;
});

export const conventionSources = Effect.fn("opencode.conventionSources")(function* (root: string, dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const sources: Array<{ path: string; identity?: string }> = [];

  for (const name of ["plugin", "plugins"]) {
    const folder = join(dir, ".opencode", name);

    if (!(yield* exists(folder)) || !within(root, yield* fs.realPath(folder)) || (yield* fs.stat(folder)).type !== "Directory") {
      continue;
    }

    for (const entry of (yield* fs.readDirectory(folder)).sort()) {
      const path = join(folder, entry);
      const info = yield* statOption(path);

      if (info?.type === "Directory" || (info?.type === "File" && /\.(js|ts)$/.test(entry))) {
        sources.push({ path, identity: yield* fs.realPath(path) });
      } else if (!info && (yield* typeAt(path)) === "SymbolicLink") {
        sources.push({ path });
      }
    }
  }

  return sources;
});
