import { rmdirSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { Effect, FileSystem, PlatformError } from "effect";

import { PackageError } from "./index.ts";

export const stagingFolder = ".office/tmp";

type Node = { kind: "folder" } | { kind: "file"; mode: number } | { kind: "other" };

/** What is at `path`, without following a link; undefined when nothing is. */
const infoAt = (fs: FileSystem.FileSystem, path: string) => fs.lstat(path).pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)));

const tree = Effect.fnUntraced(function* (root: string, source: boolean) {
  const fs = yield* FileSystem.FileSystem;
  const nodes = new Map<string, Node>();

  const visit = (path: string): Effect.Effect<void, PackageError | PlatformError.PlatformError> => Effect.gen(function* () {
    const absolute = join(root, path);
    const info = yield* infoAt(fs, absolute);

    if (info?.type === "Directory") {
      nodes.set(path, { kind: "folder" });

      for (const name of (yield* fs.readDirectory(absolute)).sort()) {
        yield* visit(join(path, name));
      }
    } else if (info?.type === "File" && path !== "") {
      nodes.set(path, { kind: "file", mode: info.mode & 0o7777 });
    } else if (source) {
      return yield* new PackageError({ message: `cannot copy ${absolute}: ${info?.type === "SymbolicLink" ? "symbolic link" : path === "" ? "expected a real folder" : "expected a regular file"}` });
    } else if (info) {
      nodes.set(path, { kind: "other" });
    }
  });

  yield* visit("");

  return nodes;
});

const directory = Effect.fnUntraced(function* (office: string, path: string, create = false) {
  const fs = yield* FileSystem.FileSystem;
  let folder = office;

  for (const part of relative(office, path).split(sep)) {
    if (!part) {
      continue;
    }
    folder = join(folder, part);
    const info = yield* infoAt(fs, folder);

    if (info?.type === "Directory") {
      continue;
    }

    if (!info && create) {
      yield* fs.makeDirectory(folder);
    } else {
      return yield* new PackageError({ message: `cannot deliver copy through ${folder}: expected a real folder` });
    }
  }
});

function sameBytes(a: Uint8Array, b: Uint8Array) {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

/** A file or folder failure as the one line office prints, in the platform's own words. */
const packageFailure = Effect.mapError((error: PackageError | PlatformError.PlatformError) => PlatformError.isPlatformError(error) ? new PackageError({ message: error.message }) : error);

/**
 * Compares a source with an already-owned or vacant destination, without following links in either
 * tree. `last` names the source's files to write after every other, such as the entrypoints that
 * load the rest.
 */
export const planCopy = Effect.fn("copyTree.planCopy")(function* (source: string, destination: string, last?: ReadonlySet<string>) {
  const fs = yield* FileSystem.FileSystem;
  const incoming = yield* tree(source, true);
  const existing = yield* tree(destination, false);
  const folders: Array<string> = [];
  const files: Array<{ path: string; mode: number }> = [];
  const entrypoints = new Map<string, number>();
  const blockers = new Set<string>();
  const stale: Array<string> = [];
  const differences: Array<string> = [];

  for (const [path, node] of incoming) {
    const current = existing.get(path);

    if (node.kind === "folder") {
      if (current?.kind === "folder") {
        continue;
      }
      folders.push(path);
    } else if (node.kind === "file") {
      if (current?.kind === "file" && node.mode === current.mode && sameBytes(yield* fs.readFile(join(source, path)), yield* fs.readFile(join(destination, path)))) {
        continue;
      }

      if (last?.has(path)) {
        entrypoints.set(path, node.mode);
      } else {
        files.push({ path, mode: node.mode });
      }
    }

    if (current && current.kind !== node.kind) {
      blockers.add(path);
    }
    differences.push(path);
  }

  // Children must go before their folders. A folder blocking an incoming file is removed
  // immediately before that file; everything else obsolete stays until the writes finish.
  for (const path of [...existing.keys()].reverse()) {
    if (incoming.has(path)) {
      continue;
    }
    let parent = dirname(path);

    while (parent !== "." && incoming.get(parent)?.kind !== "file") {
      parent = dirname(parent);
    }

    if (parent === ".") {
      stale.push(path);
    }
    differences.push(path);
  }

  for (const path of last ?? []) {
    const mode = entrypoints.get(path);

    if (mode !== undefined) {
      files.push({ path, mode });
    }
  }

  const write = Effect.fn("copyTree.write")(function* (office: string) {
    const staging = join(office, stagingFolder);

    if (files.length) {
      yield* directory(office, staging, true);
    }
    yield* directory(office, dirname(destination), true);

    for (const path of folders) {
      const target = join(destination, path);

      yield* directory(office, dirname(target));

      if (blockers.has(path)) {
        yield* fs.remove(target, { force: true });
      }
      yield* fs.makeDirectory(target);
    }

    for (const { path, mode } of files) {
      const target = join(destination, path);

      yield* Effect.scoped(Effect.gen(function* () {
        const staged = yield* fs.makeTempFileScoped({ directory: staging, prefix: "copy-" });

        yield* fs.writeFile(staged, yield* fs.readFile(join(source, path)));
        yield* fs.chmod(staged, mode);
        yield* directory(office, dirname(target));

        if (existing.get(path)?.kind === "folder") {
          yield* fs.remove(target, { recursive: true });
        }
        yield* fs.rename(staged, target);
      }));
    }

    for (const path of stale) {
      const target = join(destination, path);

      yield* directory(office, dirname(target));

      // Only an empty folder: anything that appeared in it since the plan stays. FileSystem has no remove-only-if-empty.
      if (existing.get(path)?.kind === "folder") {
        yield* Effect.try({ try: () => rmdirSync(target), catch: error => new PackageError({ message: error instanceof Error ? error.message : String(error) }) });
      } else {
        yield* fs.remove(target);
      }
    }
  }, packageFailure);

  return { differences, write };
}, packageFailure);

/** A copy's plan, as `planCopy` makes it. */
export type CopyPlan = Effect.Success<ReturnType<typeof planCopy>>;
