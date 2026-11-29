import { dirname, join, relative } from "node:path";
import { Effect, FileSystem, Stream } from "effect";
import { ChildProcess } from "effect/process";
import { openCheckoutLease, publicationLease } from "../../checkout-lease.ts";
import { gitMarkerAbove } from "../../exclude-plumbing.ts";
import { atomicWrite } from "../../lib/atomic-write.ts";
import { plain } from "../../lib/plain.ts";
import { OfficeError } from "../../office.ts";
import type { PackageLock, ToolLock } from "../../lock-schema.ts";
import { editLock, lockFile, lockSections, packageSectionKey, publicationBusy, readLockText } from "../../versions.ts";
import { checkInstalled, checkPath, installedRoot, installedSelection } from "../installed/paths.ts";
import { readRecord } from "../sources/copies.ts";

// office.yaml's bytes as they are, a leading BOM included.
const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });

export type Candidate = { dir: string; folder: string; original: string; lock: string | null; installed?: string };

const layout = [
  ["installed-links/node_modules/@office", "node_modules/@office", "folder"],
  ["withdrawals", "withdrawals", "folder"],
  ["unavailable.json", "unavailable.json", "file"],
  ["selection.json", "selection.json", "file"],
] as const;

/** Checks destinations before staging or installing, without following links at owned paths. */
export const checkDestinations = Effect.fn("publication.checkDestinations")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const root = installedRoot(dir);

  yield* plain(() => {
    checkInstalled(dir);
    checkPath(join(root, "tmp"), "folder");
    checkPath(join(root, "resolved/checkout-leases"), "folder");
    checkPath(join(dir, "office.yaml"), "file");
    checkPath(join(dir, lockFile), "file");
  });

  for (const child of ["packages", "withdrawals"]) {
    const parent = join(root, child);

    if (yield* plain(() => checkPath(parent, "folder"))) {
      for (const name of yield* fs.readDirectory(parent)) yield* plain(() => checkPath(join(parent, name), "folder"));
    }
  }
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError(error.message))));

/** Git's paths of `paths` it tracks in `dir`'s index, with how `git ls-files` ended. */
const trackedPaths = (dir: string, paths: string[]) => Effect.scoped(Effect.gen(function* () {
  const child = yield* ChildProcess.make("git", ["ls-files", "-z", "--", ...paths], { cwd: dir, stdin: "ignore", detached: false });
  const [stdout, stderr, status] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode], { concurrency: "unbounded" });

  return { status: Number(status), stdout, problem: stderr.trim() };
})).pipe(Effect.catchTag("PlatformError", error => Effect.succeed({ status: 1, stdout: "", problem: error.message })));

const refuseTrackedCopies = Effect.fnUntraced(function* (dir: string) {
  const read = yield* trackedPaths(dir, [".office/packages", ...layout.map(([, target]) => `.office/${target}`)]);
  const marker = read.status === 0 ? undefined : yield* plain(() => gitMarkerAbove(dir));

  if (marker !== undefined) {
    return yield* new OfficeError(`cannot inspect Git's index for installed package files at ${marker}: ${read.problem}`);
  }

  if (read.status === 0 && read.stdout) {
    return yield* new OfficeError(`cannot replace Office's installed package files: ${read.stdout.split("\0")[0]} is tracked in Git; remove the installed files from the index and run office sync again`);
  }
});

/** The publication lease, held until the scope closes. */
const publicationLeased = (dir: string) => Effect.acquireRelease(
  plain(() => {
    const lease = openCheckoutLease(dir, publicationLease);

    try {
      lease.acquire(publicationBusy);

      return lease;
    } catch (error) {
      lease[Symbol.dispose]();

      throw error;
    }
  }),
  lease => Effect.sync(() => lease[Symbol.dispose]()),
);

/**
 * Moves a staged candidate into place under the publication lease: the package folders, the
 * layout's links and files, office.yaml when an update changed it, and office.lock's packages
 * (and tools, with `editTools`) when they changed. Refuses, before moving anything, a candidate
 * that office.yaml, office.lock or another publication superseded.
 */
export const installPackages = Effect.fn("publication.installPackages")(function* ({ dir, folder, original, lock, installed: prior }: Candidate, updated: string, packages: PackageLock, editTools?: (previous: ToolLock) => ToolLock) {
  const fs = yield* FileSystem.FileSystem;
  const root = installedRoot(dir);
  const yaml = join(dir, "office.yaml");

  yield* checkDestinations(dir);

  yield* Effect.scoped(Effect.gen(function* () {
    yield* publicationLeased(dir);
    yield* checkDestinations(dir);
    yield* refuseTrackedCopies(dir);

    const before = lockSections(lock).packages;
    const now = lockSections(yield* plain(() => readLockText(dir)));

    if (now.unknown) return yield* now.unknown;

    if (!before.ok) return yield* before.error;
    const key = packageSectionKey(before.value);

    if (utf8.decode(yield* fs.readFile(yaml)) !== original || !now.packages.ok || packageSectionKey(now.packages.value) !== key || (yield* plain(() => installedSelection(dir))) !== prior) {
      return yield* new OfficeError(`package publication superseded; retry with the current office.yaml and ${lockFile}`);
    }

    const pinsChanged = packageSectionKey(packages) !== key;

    if (pinsChanged || editTools) {
      for (const section of [now.runtime, now.tools]) if (!section.ok) return yield* section.error;
    }

    const installed = join(root, "packages");
    const staged = join(folder, "packages");
    const retired = join(folder, "retired");

    yield* fs.makeDirectory(installed, { recursive: true });
    yield* fs.makeDirectory(join(root, "node_modules"), { recursive: true });
    yield* fs.makeDirectory(join(retired, "packages"), { recursive: true });

    const old = new Set(yield* fs.readDirectory(installed));
    const incoming = new Set(yield* fs.readDirectory(staged));
    const names = new Set(incoming);

    for (const name of old) {
      if (!names.has(name) && (yield* plain(() => readRecord(join(installed, name))))) names.add(name);
    }

    for (const name of names) {
      const destination = join(installed, name);

      if (old.has(name)) yield* fs.rename(destination, join(retired, "packages", name));

      if (incoming.has(name)) yield* fs.rename(join(staged, name), destination);
    }

    // Hooks keep their admitted module paths during application, including any lazy imports.
    for (const name of incoming) yield* fs.symlink(relative(staged, join(installed, name)), join(staged, name));

    for (const [source, target, type] of layout) {
      const destination = join(root, target);

      if (type === "folder" && (yield* plain(() => checkPath(destination, type)))) {
        const aside = join(retired, "layout", target);

        yield* fs.makeDirectory(dirname(aside), { recursive: true });
        yield* fs.rename(destination, aside);
      }

      yield* fs.rename(join(folder, source), destination);
    }

    if (updated !== original) yield* plain(() => atomicWrite(yaml, updated, checkPath(yaml, "file")?.mode));

    if (pinsChanged || editTools) yield* plain(() => editLock(dir, sections => {
      sections.packages = packages;

      if (editTools) sections.tools = editTools(sections.tools);
    }, { leased: true }));
  }));
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError(error.message))));
