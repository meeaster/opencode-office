import { isAbsolute, join, relative, sep } from "node:path";
import { Effect, FileSystem, Result, Schema } from "effect";
import { decode, openDecodeOptions } from "../../parse.ts";

const LocalManifest = Schema.Struct({ name: Schema.String, exports: Schema.Unknown });

/** The files of a plugin folder OpenCode loads first, which a copy writes after every other. */
export const pluginEntrypoints = Effect.fn("opencode.pluginEntrypoints")(function* (source: string) {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.realPath(source);
  const files = new Set<string>();
  const bytes = yield* fs.readFile(join(directory, "package.json")).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)),
    Effect.catchReason("PlatformError", "BadResource", () => Effect.succeed(undefined)),
  );
  let manifest: unknown;

  try {
    // A byte order mark stays, as readFileSync's "utf8" kept it: JSON.parse refuses it, as before.
    manifest = bytes === undefined ? undefined : JSON.parse(new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes));
  } catch {
    manifest = undefined;
  }

  const read = decode(LocalManifest, manifest, openDecodeOptions);
  const name = Result.isSuccess(read) && read.success.exports !== undefined ? read.success.name : undefined;
  const parts = [["server", ""], ["tui"], ["rpc"], name ? ["gui-experimental"] : ["gui-experimental.cjs", "gui-experimental.js"]];

  // Use the same resolver and entrypoint order as OpenCode's Host.resolve: Bun's, which Effect doesn't offer.
  for (const candidates of parts) {
    for (const candidate of candidates) {
      const specifier = name ? (candidate ? `${name}/${candidate}` : name) : join(directory, candidate || "index");
      let resolved: string;

      try {
        resolved = Bun.resolveSync(specifier, directory);
      } catch {
        continue;
      }

      const path = relative(directory, resolved);

      if (path && path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path)) files.add(path);
      break;
    }
  }

  files.add("package.json");

  return files;
});
