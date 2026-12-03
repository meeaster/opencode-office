import { lstatSync } from "node:fs";
import { join } from "node:path";
import { Effect, FileSystem } from "effect";
import { OfficeError } from "../../office.ts";

export const installedRoot = (dir: string) => join(dir, ".office");
export const selectionFile = (dir: string) => join(installedRoot(dir), "selection.json");

/** What is at `path`, without following a link there; undefined when nothing is. Fails when it is not a real `type`. */
export const checkPath = Effect.fn("installed.checkPath")(function* (path: string, type: "folder" | "file") {
  const fs = yield* FileSystem.FileSystem;

  const entry = yield* fs.lstat(path).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)),
    Effect.mapError(error => new OfficeError({ message: error.message })),
  );

  if (entry && entry.type !== (type === "folder" ? "Directory" : "File")) {
    return yield* new OfficeError({ message: `cannot use ${path}: expected a real ${type}; move it aside and run office sync --packages` });
  }

  return entry;
});

export const checkInstalled = Effect.fn("installed.checkInstalled")(function* (dir: string) {
  const root = installedRoot(dir);

  for (const folder of ["", "packages", "node_modules", "node_modules/@office", "withdrawals", "resolved"]) {
    yield* checkPath(join(root, folder), "folder");
  }

  for (const file of ["selection.json", "unavailable.json"]) {
    yield* checkPath(join(root, file), "file");
  }
});

export const hasPublishedSet = Effect.fn("installed.hasPublishedSet")(function* (dir: string) {
  return (yield* checkPath(selectionFile(dir), "file")) !== undefined;
});

/** Identifies the selection already on disk, even when two syncs use identical pins. */
export const installedSelection = Effect.fn("installed.installedSelection")(function* (dir: string) {
  // FileSystem's file info has no change time, which tells two selections with the same bytes apart.
  const entry = yield* Effect.sync(() => lstatSync(selectionFile(dir), { throwIfNoEntry: false, bigint: true }));

  if (entry) {
    return `${entry.ino}:${entry.ctimeNs}`;
  }
});
