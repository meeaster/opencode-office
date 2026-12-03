import { cpSync } from "node:fs";
import { join } from "node:path";
import { Effect, FileSystem } from "effect";
import { failure, isFailure } from "../../lib/change.ts";
import type { Change } from "../../lib/change.ts";
import { renameNoReplace } from "../../lib/no-replace.ts";
import { OfficeError } from "../../office.ts";
import type { Office, PackageEntry } from "../../office.ts";
import type { PackageLock } from "../../lock-schema.ts";
import { materializePackage, readRecord, sourceDifferences, verifiedCommit } from "../sources/copies.ts";
import type { ResolvedPackages } from "../sources/selection.ts";
import { applicationLease } from "./lease.ts";

/**
 * Copies the folder `from` to `to` with its links as they are. Node's: Effect's `copy` resolves
 * links and takes no filter.
 */
export const copyVerbatim = (from: string, to: string, filter?: (path: string) => boolean) => Effect.try({
  try: () => cpSync(from, to, { recursive: true, verbatimSymlinks: true, filter }),
  catch: error => new OfficeError({ message: error instanceof Error ? error.message : String(error) }),
});

/** What lstat says about `path`, or undefined when nothing is there. */
const lstatIfAny = (path: string) => FileSystem.FileSystem.pipe(
  Effect.flatMap(fs => fs.lstat(path)),
  Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)),
);

/** A package's failure, whatever it is, a defect included, is that package's FAILED line. */
const anyFailure = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, unknown, R> => effect.pipe(Effect.catchDefect(defect => Effect.fail(defect)));

/**
 * The commit to install a Git package at: its office.lock entry's while that entry has the
 * selected repo, path and ref (and, for a full-SHA ref, names that commit). Without one, a matching
 * installed copy is kept from its source record, else the ref is resolved (`fetchPackage`).
 */
function boundCommit(lock: PackageLock, entry: PackageEntry): string | undefined {
  const locked = lock.get(entry.name);

  if (locked && entry.source && !sourceDifferences(locked, entry.source).length && verifiedCommit(locked.ref, locked.commit)) {
    return locked.commit;
  }
}

/**
 * Stages each selected Git and built-in package's copy in `folder`, under the package application
 * lease: a package that fails is rejected with its FAILED line, and the rest still stage. Copies
 * deselected packages' folders to `withdrawals`, for their panels' files.
 */
export const prepareSources = Effect.fn("publication.prepareSources")(function* (office: Office, selection: ResolvedPackages, folder: string, previous: string, lock: PackageLock, commits: ReadonlyMap<string, string>, lines: Array<Change>) {
  const fs = yield* FileSystem.FileSystem;
  const packages = join(folder, "packages");
  yield* fs.makeDirectory(packages);
  const validate: Array<string> = [];
  const rejected: Array<string> = [];

  yield* Effect.scoped(Effect.gen(function* () {
    yield* applicationLease(office.dir);

    for (const item of selection.packages) {
      if (item.kind === "local") {
        continue;
      }
      const old = join(previous, "packages", item.entry.name);
      const dir = join(packages, item.entry.name);

      if ((yield* lstatIfAny(old))?.type === "SymbolicLink") {
        return yield* new OfficeError({ message: `cannot materialize redirected package ${old}` });
      }

      const locked = boundCommit(lock, item.entry);
      const bound = commits.get(item.entry.name) ?? locked;
      let copiedPrevious = false;

      yield* anyFailure(Effect.gen(function* () {
        if (yield* fs.exists(old)) {
          yield* copyVerbatim(old, dir);
          copiedPrevious = true;
        }

        const materialized = yield* materializePackage(office, item, packages, bound);

        lines.push(...materialized.changes);

        if (materialized.changes.some(isFailure)) {
          rejected.push(item.entry.name);
        } else if (materialized.changes.length) {
          validate.push(item.entry.name);

          if (locked && locked === bound && !(yield* fs.exists(old))) {
            // Exact repair of a lost copy at its locked commit, independently of whether new
            // registrations are admitted. Never at an update's override or a floating tag.
            const record = yield* readRecord(dir);

            if (record && "repo" in record && record.commit === bound) {
              const repair = join(folder, `repair-${item.entry.name}`);
              yield* copyVerbatim(dir, repair);
              yield* fs.makeDirectory(join(previous, "packages"), { recursive: true });
              yield* renameNoReplace(repair, old).pipe(Effect.mapError(error => new OfficeError({ message: error.message })));
            }
          }
        }
      })).pipe(Effect.catch(error => Effect.gen(function* () {
        rejected.push(item.entry.name);
        lines.push(failure(`FAILED package ${item.entry.name}: ${error instanceof Error ? error.message : String(error)}`));

        if (!copiedPrevious) {
          yield* fs.remove(dir, { force: true, recursive: true });
        }
      })));

      item.dir = dir;
    }

    // A deferred or incomplete application still needs removed packages' panel files.
    const withdrawals = join(folder, "withdrawals");
    yield* fs.makeDirectory(withdrawals);
    const selected = new Set(selection.packages.map(pkg => pkg.entry.name));

    for (const source of ["withdrawals", "packages"]) {
      const parent = join(previous, source);

      if (!(yield* fs.exists(parent))) {
        continue;
      }

      for (const entry of yield* fs.readDirectoryEntries(parent)) {
        if (entry.type !== "Directory" || selected.has(entry.name)) {
          continue;
        }
        const old = join(parent, entry.name);

        if (source === "packages" && (yield* readRecord(old)) === undefined) {
          continue;
        }
        yield* copyVerbatim(old, join(withdrawals, entry.name));
      }
    }
  }));

  return { validate, rejected };
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));
