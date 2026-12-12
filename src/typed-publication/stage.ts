import { dirname, join, relative } from "node:path";
import { Effect, FileSystem } from "effect";
import { pulledFolder } from "../bound-paths.ts";
import type { GatheredPackage } from "../gather.ts";
import { sha256 } from "../lib/hash.ts";
import type { Office } from "../office.ts";
import { OfficeError } from "../office-error.ts";
import { shippedFile } from "../tool.ts";
import { authoringPaths, digestFiles, realDirectory, treeDigest, treeFiles } from "./inputs.ts";
import { stageGeneratedReader } from "./scripts.ts";

export type StagedPackage = {
  readonly id: string;
  readonly folder: string;
  readonly root: string;
  readonly sourceDigest: string;
  readonly digest: string;
};

function deliver(path: string) {
  return shippedFile(path) && path !== ".source.json" && !/^(?:tests|__tests__)\//.test(path) && !/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(path);
}

/** Recompute a delivery receipt without filtering out foreign files or following links. */
export const packageDigest = Effect.fn("publication.packageDigest")(function* (dir: string) {
  return yield* digestFiles(dir, yield* treeFiles(dir));
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));

/** The caller owns a fresh staging directory and its cleanup. Only the candidate's packages/ is created here. */
export const stagePackages = Effect.fn("publication.stagePackages")(function* (office: Office, packages: ReadonlyArray<GatheredPackage>, stagingDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* authoringPaths(office.dir);
  const staging = join(stagingDir, "packages");
  const ids = new Set<string>();

  yield* realDirectory(stagingDir);
  const candidate = relative(office.dir, stagingDir);
  if (!candidate || candidate === ".office" || /^(?:\.office\/packages|packages|config|node_modules|test\/plugin-host)(?:\/|$)/.test(candidate)) {
    return yield* new OfficeError({ message: `cannot stage in a live package tree: ${stagingDir}` });
  }
  for (const { entry: { name }, dir, kind } of packages) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(name) || ids.has(name)) {
      return yield* new OfficeError({ message: `invalid or duplicate package id: ${name}` });
    }
    ids.add(name);
    if (kind === "local" && !relative(office.dir, dir).startsWith("packages/")) {
      return yield* new OfficeError({ message: `local package ${name} must be under packages/` });
    }
    if (stagingDir === dir || stagingDir.startsWith(dir + "/")) {
      return yield* new OfficeError({ message: `cannot stage inside package ${name}` });
    }
  }

  yield* fs.makeDirectory(staging);
  const staged: Array<StagedPackage> = [];
  for (const { entry: { name: id }, dir, kind } of packages) {
    const folder = join(staging, id);
    const root = join(office.dir, pulledFolder, id);
    const files = yield* treeFiles(dir, kind === "local" ? { office: office.dir, paths } : {});

    yield* fs.makeDirectory(folder);
    const rows = yield* Effect.forEach(files, Effect.fnUntraced(function* (file) {
      const bytes = yield* fs.readFile(join(dir, file.path));
      if (deliver(file.path)) {
        const target = join(folder, file.path);

        if (file.mode & 0o7000) {
          return yield* new OfficeError({ message: `refusing special permissions on ${id}/${file.path}` });
        }
        yield* fs.makeDirectory(dirname(target), { recursive: true });
        yield* fs.writeFile(target, bytes, { flag: "wx" });
        yield* fs.chmod(target, file.mode);
      }
      return { ...file, hash: sha256(bytes) };
    }), { concurrency: 8 });

    if (id === "secrets") {
      yield* stageGeneratedReader(office, packages, dir, folder);
    }
    const digest = id === "secrets" ? yield* packageDigest(folder) : treeDigest(rows.filter(row => deliver(row.path)));
    staged.push({ id, folder, root, sourceDigest: treeDigest(rows), digest });
  }
  return staged;
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));
