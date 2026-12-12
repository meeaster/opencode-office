// The launcher embeds the starter; an installed core reads its own files from disk.
import { dirname, join, resolve } from "node:path";

import { Effect, FileSystem } from "effect";
import type { PlatformError } from "effect/PlatformError";

import manifest from "../package.json";
import { git } from "./git.ts";
import { home, xdgCacheHome } from "./lib/env.ts";
import { sha256 } from "./lib/hash.ts";
import { OfficeError } from "./office.ts";

/** The full commit `src/build.ts` compiled from, with "+uncommitted" for a tree with changes. Defined only in the executable. */
declare const OFFICE_COMMIT: string;

/** The version `src/build.ts` compiled, such as 0.1.0 or a release's 0.1.0-20261116T154210Z. Defined only in the executable. */
declare const OFFICE_VERSION: string;

// The installed core is loaded from disk even in a compiled launcher process.
const root = typeof OFFICE_VERSION === "string" ? import.meta.dir : resolve(import.meta.dir, "..");

/** The tool's GitHub repository, which publishes its releases and first-party packages. */
export const toolRepository = "meeaster/opencode-office";

/** A path inside the tool's files, such as "template/office" or "packages/knowledge". */
export function toolPath(path: string): string {
  return join(root, path);
}

/**
 * Whether a built-in package's file, by its path in the package, reaches offices. Its tests stay in the tool (`pnpm
 * test` runs them, an office never does), and so do its panel's sources: an office gets the built bundle in `gui/dist/`.
 */
export const shippedFile = (file: string) => !file.startsWith("test/") && (!file.startsWith("gui/") || file.startsWith("gui/dist/"));

/**
 * Writes a tool file to `target`. Embedded files lose their mode, so scripts are recognised by
 * name: every executable the tool ships is a `.sh` file.
 */
export const writeToolFile = Effect.fn("tool.writeToolFile")(function* (target: string, content: string) {
  const fs = yield* FileSystem.FileSystem;

  yield* fs.makeDirectory(dirname(target), { recursive: true });
  yield* fs.writeFileString(target, content, { mode: target.endsWith(".sh") ? 0o755 : 0o644 });
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));

/** Every file under a tool folder, as paths relative to it, sorted. */
export const toolFiles = Effect.fn("tool.toolFiles")(function* (folder: string) {
  const fs = yield* FileSystem.FileSystem;
  const files: Array<string> = [];

  const walk = (path: string): Effect.Effect<void, PlatformError> => Effect.gen(function* () {
    for (const entry of yield* fs.readDirectoryEntries(toolPath(join(folder, path)))) {
      // A panel's build installs its dependencies beside its sources; they never ship.
      if (entry.type === "Directory" && entry.name !== "node_modules") {
        yield* walk(join(path, entry.name));
      } else if (entry.type === "File") {
        files.push(join(path, entry.name));
      }
    }
  });

  yield* walk("");

  return files.sort();
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));

/** git's trimmed output in the checkout; a failure quotes its standard error, as execFileSync's did. */
const checkoutGit = (args: Array<string>) => git(args, root);

/** The full commit of the checkout, for a run from source; "+uncommitted" when the tree has changes. */
export const checkoutCommit = Effect.fn("tool.checkoutCommit")(function* () {
  return `${yield* checkoutGit(["rev-parse", "HEAD"])}${(yield* checkoutGit(["status", "--porcelain"])) === "" ? "" : "+uncommitted"}`;
});

let runCommit: string | undefined;

/** The checkout's commit as this process first read it: a run from source reads it once. */
const sourceCommit = Effect.fn("tool.sourceCommit")(function* () {
  runCommit ??= yield* checkoutCommit();

  return runCommit;
});

/** The full commit the tool was built from (run from a checkout, its HEAD), and whether the tree had changes. */
export const buildCommit = Effect.fn("tool.buildCommit")(function* () {
  const [sha = "", dirty] = (Bun.isStandaloneExecutable ? OFFICE_COMMIT : yield* sourceCommit()).split("+");

  return { sha, dirty: dirty !== undefined };
});

/** What an `office` was built from: its version, the commit's 12-character hash, and whether the tree had changes. */
export type Build = { version: string; commit: string; dirty: boolean };

export const build = Effect.fn("tool.build")(function* () {
  const { sha, dirty } = yield* buildCommit();

  return { version: Bun.isStandaloneExecutable ? OFFICE_VERSION : manifest.version, commit: sha.slice(0, 12), dirty } satisfies Build;
});

/** `office --version`: the version and the commit it was built from. */
export const version = Effect.fn("tool.version")(function* () {
  const { version: built, commit, dirty } = yield* build();

  return `office ${built} (commit ${commit}${dirty ? ", built with uncommitted changes" : ""})`;
});

/** How a systemd unit runs this office command: the executable itself, or the checkout's launcher. */
export function officeCommand(): string {
  if (Bun.isStandaloneExecutable) {
    return process.execPath;
  }
  return Bun.main.endsWith("/src/launcher/main.ts") ? Bun.main : toolPath("bin/office");
}

/**
 * The tool's compose.yaml as a real file, for Docker, which can't read files inside the
 * executable. It is unpacked once per content under ~/.cache/office/, so a build with a different
 * file never reuses a stale one; older folders are removed.
 */
export const unpackedCompose = Effect.fn("tool.unpackedCompose")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const exists = (path: string) => fs.exists(path).pipe(Effect.orElseSucceed(() => false));
  // Decoded keeping a byte-order mark, as readFileSync's "utf8" did: it is the file Docker reads.
  const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(yield* fs.readFile(toolPath("compose.yaml")));
  const cache = join((yield* xdgCacheHome) ?? join(yield* home, ".cache"), "office");
  const dir = join(cache, `compose-${sha256(text).slice(0, 16)}`);
  const file = join(dir, "compose.yaml");

  if (yield* exists(dir)) {
    return file;
  }

  for (const entry of (yield* exists(cache)) ? yield* fs.readDirectory(cache) : []) {
    if (entry.startsWith("compose-")) {
      yield* fs.remove(join(cache, entry), { recursive: true, force: true });
    }
  }

  // Written beside the final folder and renamed, so an interrupted unpack is never used.
  const staging = `${dir}.${process.pid}`;

  yield* writeToolFile(join(staging, "compose.yaml"), text);
  yield* fs.rename(staging, dir);

  return file;
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));
