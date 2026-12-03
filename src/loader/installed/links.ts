// How packages reach each other: one directory link per package in a package set's
// node_modules/@office, so `@office/<name>/…` resolves by ordinary node_modules lookup with the
// package's package.json `exports` enforced by Bun.
import { dirname, join, relative } from "node:path";
import { Effect, FileSystem } from "effect";
import { failure } from "../../lib/change.ts";
import type { Change } from "../../lib/change.ts";
import { OfficeError } from "../../office.ts";
import { packageLinks } from "../../bound-paths.ts";
import { sdkName } from "../sources/manifest.ts";
import type { ResolvedPackage } from "../sources/selection.ts";
import { toolFiles, toolPath, writeToolFile } from "../../tool.ts";
import { installedRoot } from "./paths.ts";

/**
 * Links each package as `<folder>/node_modules/@office/<name>`, relative, so the office can move;
 * a package this sync `rejected` gets none, so nothing imports it.
 */
export const writePackageLinks = Effect.fn("links.writePackageLinks")(function* (folder: string, packages: ReadonlyArray<ResolvedPackage>, rejected: ReadonlyArray<string>, at: string = folder) {
  const fs = yield* FileSystem.FileSystem;
  const links = packageLinks(folder);

  yield* fs.makeDirectory(links, { recursive: true });

  for (const pkg of packages) {
    if (rejected.includes(pkg.entry.name)) {
      continue;
    }
    yield* fs.symlink(relative(packageLinks(at), pkg.dir), join(links, pkg.entry.name));
  }
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));

/** Stops Bun's upward lookup from finding a rejected or deselected provider in the installed set. */
export const blockInstalledFallback = Effect.fn("links.blockInstalledFallback")(function* (folder: string, installed: string, rejected: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem;
  const published = packageLinks(installed);
  const blocked = new Set(rejected);

  if (yield* fs.exists(published)) {
    for (const name of yield* fs.readDirectory(published)) {
      blocked.add(name);
    }
  }

  for (const name of blocked) {
    const path = join(packageLinks(folder), name);

    if (yield* present(path)) {
      continue;
    }
    yield* fs.makeDirectory(path);
    yield* fs.writeFileString(join(path, "package.json"), JSON.stringify({ name: `@office/${name}`, exports: {} }));
  }
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));

/** Whether anything, a dangling link included, is at `path`. */
const present = (path: string) => entryAt(path).pipe(Effect.map(entry => entry !== undefined));

/** What is at `path`, without following a link there; undefined when nothing is. */
const entryAt = (path: string) => Effect.gen(function* () {
  return yield* (yield* FileSystem.FileSystem).lstat(path);
}).pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)));

// Decoded keeping a byte-order mark, as readFileSync's "utf8" did.
const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });

/**
 * Writes the SDK's source as `<folder>/node_modules/@office/sdk`, beside the package links, so
 * editors and tsc resolve a package's `@office/sdk` import. Its root is types only: its runtime
 * entry throws, since a package office loads gets the executable's own SDK. Its
 * `./applied-settings` entry runs, for a package's Bun scripts.
 */
export const writeSdk = Effect.fn("links.writeSdk")(function* (folder: string) {
  const fs = yield* FileSystem.FileSystem;
  const target = join(packageLinks(folder), sdkName);

  for (const file of yield* toolFiles("sdk")) {
    yield* writeToolFile(join(target, file), utf8.decode(yield* fs.readFile(toolPath(`sdk/${file}`)).pipe(Effect.mapError(error => new OfficeError({ message: error.message })))));
  }
});

export const editorLinks = "packages/node_modules/@office";

const leftAsItIs = (what: string, kind: string): Array<Change> => [`${what} is not Office's ${kind}; left as it is, so editors may not resolve @office imports (move it aside and sync to restore the link)`];

/**
 * Points `packages/node_modules/@office` at the published set's links, so an editor (and a run
 * from source) resolves a local package's `@office/…` imports. The compiled office doesn't use
 * it. Creates it when missing and corrects a link that points elsewhere; a real file or folder
 * there is the owner's, reported and left, and so is a `packages/node_modules` that isn't a real
 * folder, so nothing is written through it. An office without a packages/ folder gets none.
 * Never fails: sync runs it after publishing, so a failure is reported as a line.
 */
export const linkForEditors = Effect.fn("links.linkForEditors")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = join(dir, editorLinks);

  const linked = Effect.gen(function* () {
    if (!(yield* fs.exists(join(dir, "packages")))) {
      return [];
    }
    const parent = yield* entryAt(dirname(path));

    if (parent && parent.type !== "Directory") {
      return leftAsItIs(dirname(editorLinks), "folder");
    }
    const target = relative(dirname(path), packageLinks(installedRoot(dir)));
    const entry = yield* entryAt(path);

    if (entry && entry.type !== "SymbolicLink") {
      return leftAsItIs(editorLinks, "link");
    }

    if (entry && (yield* fs.readLink(path)) === target) {
      return [];
    }
    yield* fs.makeDirectory(dirname(path), { recursive: true });
    const temporary = `${path}.${process.pid}`;
    // A crashed run with the same pid may have left one.
    yield* fs.remove(temporary, { force: true });
    yield* fs.symlink(target, temporary);
    yield* fs.rename(temporary, path);

    return [`${entry ? "corrected" : "linked"} ${editorLinks} to the published package set, for editors`];
  });

  return yield* linked.pipe(Effect.catchTag("PlatformError", error => Effect.succeed([failure(`FAILED ${editorLinks}: ${error.message}`)])));
});
