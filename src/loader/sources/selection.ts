import { join } from "node:path";
import { Effect, FileSystem } from "effect";
import { pulledFolder } from "../../bound-paths.ts";
import type { PackageKind } from "../../bound-paths.ts";
import { OfficeError } from "../../office.ts";
import type { Office, PackageEntry } from "../../office.ts";

/** A package the office has, with the source folder to read (possibly bound or staged). */
export type ResolvedPackage = { entry: PackageEntry; kind: PackageKind; dir: string };

/** Why a package isn't installed, or its plugin isn't linked. */
export type PackageProblem = { packages: Array<string>; message: string };

const folders = Effect.fnUntraced(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;

  if (!(yield* fs.exists(dir))) {
    return [];
  }

  return (yield* fs.readDirectoryEntries(dir)).filter((entry) => entry.type === "Directory" && !entry.name.startsWith(".")).map((entry) => entry.name);
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));

/** The package folders in `.office/packages/`, declared or not. */
export const pulledFolders = Effect.fn("selection.pulledFolders")(function* (office: Office) {
  return yield* folders(join(office.dir, pulledFolder));
});
