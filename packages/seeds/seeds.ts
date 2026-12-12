// Seeded files: files a package declares in its `setup` (handles.ts), laid down once in the office
// and the owner's from then on. Each path a package handles gets a receipt (store.ts): the SHA-256
// of the bytes office created, or `existing: true` for a file that was already there. Sync never
// creates a file for a path with a receipt again, so a seeded file the office deletes stays deleted
// on every clone. Seeds never deletes an owner's file.
//
// When a package's seed changes, `classifySeed` compares the receipt, the stored seed, the
// package's seed and the office's file: sync replaces only a file whose bytes equal the stored
// seed, and a file with other bytes is pending until `office seeds settle` records the new seed.
// Nothing about pending is stored; it is worked out on each run.
import { dirname, join } from "node:path";

import { Effect, FileSystem, Result } from "effect";
import type { PlatformError } from "effect";
import { PackageError } from "@office/core/sdk";
import type { Entry, Problem } from "@office/core/sdk";
import type { Seed } from "./handles.ts";
import { atomicWrite, byPath, entryAt, keepSeedAttributes, plainPath, readReceipts, readStoredSeed, receiptsFile, sameReceipts, seedsCommand, seedStore, sha256, storedSeedFault, storeSeed, writeReceipts } from "./store.ts";
import type { Receipt, Receipts } from "./store.ts";

/** A seed file as the declarations want it: its office path, its package, its bytes and mode, and the package file it came from (none for text). */
export type Desired = { path: string; owner: string; bytes: Uint8Array; mode: number; origin?: string };

/** The desired seed files, by office path. */
export type DesiredSeeds = Map<string, Desired>;

type Fs = FileSystem.FileSystem;

/**
 * Why office won't lay a seed at `file` in the office at `dir`: a path that isn't plain, a path in
 * `.office/`, which is office's own, or a folder on the way to it that is a link or not a folder,
 * which could lead outside the office. Folders that don't exist yet are fine: they are made as
 * real folders.
 */
const destinationProblem = Effect.fnUntraced(function* (dir: string, file: string) {
  if (!plainPath(file)) {
    return "not a plain path relative to the office";
  }
  const parts = file.split("/");

  // Compared without case, as a case-insensitive filesystem would.
  if (parts[0].toLowerCase() === ".office") {
    return "in .office/, which office manages";
  }

  for (let depth = 1; depth < parts.length; depth++) {
    const folder = parts.slice(0, depth).join("/");
    const info = yield* entryAt(join(dir, folder));

    if (info === undefined) {
      return undefined;
    }

    if (info.type !== "Directory") {
      return `${folder} is ${info.type === "SymbolicLink" ? "a link" : "not a folder"}, which office doesn't follow`;
    }
  }

  return undefined;
});

/** A source's files and folders, by their paths relative to the source; a folder source's own is "". */
type Found = { files: Array<{ relative: string; path: string }>; folders: Array<string>; problems: Array<string> };

const refusedSource = (problem: string): Found => ({ files: [], folders: [], problems: [problem] });

/** Every file and folder under folder `path` (relative paths below it, sorted), refusing a link or anything but files and folders. */
const filesUnder = (path: string, below: string, found: Found): Effect.Effect<void, PlatformError.PlatformError, Fs> => Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const entries = [...(yield* fs.readDirectoryEntries(path))].sort((left, right) => (left.name < right.name ? -1 : 1));

  for (const entry of entries) {
    const relative = below === "" ? entry.name : `${below}/${entry.name}`;
    const full = join(path, entry.name);

    if (entry.type === "SymbolicLink") {
      found.problems.push(`${relative} is a link, which seeds don't follow`);
    } else if (entry.type === "Directory") {
      found.folders.push(relative);
      yield* filesUnder(full, relative, found);
    }
    else if (entry.type === "File") {
      found.files.push({ relative, path: full });
    } else {
      found.problems.push(`${relative} is not a file or a folder`);
    }
  }
});

/** `sourceFiles` below the package's resolved folder `root`; fails when the filesystem does. */
const filesOf = Effect.fnUntraced(function* (root: string, source: string) {
  const parts = source.split("/");

  for (let depth = 1; depth <= parts.length; depth++) {
    const path = join(root, ...parts.slice(0, depth));
    const info = yield* entryAt(path);

    if (info === undefined || (depth < parts.length && info.type === "File")) {
      return refusedSource(`source ${source} does not exist in the package`);
    }

    if (info.type === "SymbolicLink") {
      return refusedSource(`source ${source}: ${parts.slice(0, depth).join("/")} is a link, which seeds don't follow`);
    }

    if (depth < parts.length) {
      continue;
    }

    if (info.type === "File") {
      const found: Found = { files: [{ relative: "", path }], folders: [], problems: [] };

      return found;
    }

    if (info.type !== "Directory") {
      return refusedSource(`source ${source} is not a file or a folder`);
    }
    const found: Found = { files: [], folders: [""], problems: [] };

    yield* filesUnder(path, "", found);

    return { ...found, problems: found.problems.map(problem => `source ${source}: ${problem}`) };
  }

  return refusedSource(`source ${source} does not exist in the package`);
});

/**
 * The files `source` names in a package loaded from `folder`: itself when it is a file, every file
 * under it when it is a folder. The package's folder may be a link, and is resolved first; nothing
 * below it may be one, so a source never leads outside the package.
 */
const sourceFiles = Effect.fnUntraced(function* (folder: string, source: string) {
  if (!plainPath(source)) {
    return refusedSource(`source ${source} is not a path inside the package`);
  }
  const fs = yield* FileSystem.FileSystem;
  const root = yield* Effect.result(fs.realPath(folder));

  if (Result.isFailure(root)) {
    return refusedSource(`its folder ${folder} can't be read: ${root.failure.message}`);
  }

  return yield* filesOf(root.success, source).pipe(Effect.catch(error => Effect.succeed(refusedSource(`source ${source} can't be read: ${error.message}`))));
});

const owners = (left: string, right: string) => (left === right ? `package ${left} twice` : `both package ${left} and package ${right}`);

/** Why office won't lay a seed at `file` (`destinationProblem`), with a filesystem error as the reason. */
const destinationRefusal = (dir: string, file: string) => destinationProblem(dir, file).pipe(Effect.catch(error => Effect.succeed(`can't be checked: ${error.message}`)));

/**
 * Every declared seed, resolved in the office at `dir`: sources found in their package and read,
 * folders expanded to their files, text as bytes. Checks everything before anything is written:
 * sources exist and stay inside their package, each declared destination and each file under it is
 * a plain path outside `.office/` with no link or file on the way, whether or not a folder holds
 * any file, no two declarations give one file, and no file is where a declaration has a folder,
 * even a folder holding no file. Clashes are found whatever is wrong with the paths. Fails listing
 * every problem, each naming its package.
 */
export const resolveSeeds = Effect.fn("seeds.resolveSeeds")(function* (dir: string, declarations: ReadonlyArray<Entry<Seed>>) {
  const fs = yield* FileSystem.FileSystem;
  const desired: DesiredSeeds = new Map();
  // The folders a folder source lays down, empty ones too: only checked against files, never made on their own.
  const folders: Array<{ path: string; owner: string }> = [];
  const problems: Array<string> = [];

  for (const { value, owner, folder } of declarations) {
    const declared = `package ${owner}'s seed ${value.destination}`;
    const refused = yield* destinationRefusal(dir, value.destination);
    const files: Array<Desired> = [];

    if (refused !== undefined) {
      problems.push(`${declared}: ${value.destination}: ${refused}`);
    }

    if (value.text !== undefined) {
      files.push({ path: value.destination, owner, bytes: new TextEncoder().encode(value.text), mode: 0o644 });
    } else {
      const found = yield* sourceFiles(folder, value.source);

      problems.push(...found.problems.map(problem => `${declared}: ${problem}`));
      folders.push(...found.folders.map(relative => ({ path: relative === "" ? value.destination : `${value.destination}/${relative}`, owner })));

      for (const file of found.files) {
        const read = yield* Effect.result(Effect.all([fs.readFile(file.path), fs.stat(file.path)]));

        if (Result.isFailure(read)) {
          problems.push(`${declared}: ${file.path} can't be read: ${read.failure.message}`);
        } else {
          files.push({ path: file.relative === "" ? value.destination : `${value.destination}/${file.relative}`, owner, bytes: read.success[0], mode: read.success[1].mode & 0o777, origin: file.path });
        }
      }
    }

    for (const file of files) {
      const first = desired.get(file.path);

      if (first !== undefined) {
        problems.push(`${file.path} is seeded by ${owners(first.owner, owner)}`);
        continue;
      }

      desired.set(file.path, file);

      // A file below an accepted destination: its own name and the folders under the destination.
      const below = refused === undefined && file.path !== value.destination ? yield* destinationRefusal(dir, file.path) : undefined;

      if (below !== undefined) {
        problems.push(`${declared}: ${file.path}: ${below}`);
      }
    }
  }

  // A file where another declaration needs a folder: for a file below it, then for a folder at or below it not yet named.
  const named = new Set<string>();

  for (const [path, file] of desired) {
    const parts = path.split("/");

    for (let depth = 1; depth < parts.length; depth++) {
      const above = desired.get(parts.slice(0, depth).join("/"));

      if (above === undefined) {
        continue;
      }
      named.add(`${above.path}\0${file.owner}`);
      problems.push(`${above.path} is a file seeded by package ${above.owner}, but package ${file.owner} seeds ${path} under it`);
    }
  }

  for (const folder of folders) {
    const parts = folder.path.split("/");

    for (let depth = 1; depth <= parts.length; depth++) {
      const above = desired.get(parts.slice(0, depth).join("/"));

      if (above === undefined || named.has(`${above.path}\0${folder.owner}`)) {
        continue;
      }
      named.add(`${above.path}\0${folder.owner}`);
      problems.push(`${above.path} is a file seeded by package ${above.owner}, but package ${folder.owner} seeds the folder ${folder.path}${depth === parts.length ? " there" : " under it"}`);
    }
  }

  if (problems.length) {
    return yield* new PackageError({ message: `no seed was written: ${problems.join("; ")}` });
  }

  return desired;
});

/**
 * What to do with a seeded path, from `classifySeed`:
 * - `current`: the package's seed is the one the receipt names; nothing to do, whatever the file holds.
 * - `replace`: the seed changed and the file still has the stored seed's bytes; sync replaces it.
 * - `advance`: the seed changed and the file is deleted or already has the new seed's bytes; sync records the new seed.
 * - `pending`: the seed changed and the file has other bytes; left to the owner (`office seeds diff`, `office seeds settle`).
 * - `dropped`: the receipt's package no longer seeds the path; sync leaves the file and drops the receipt.
 * - `blocked`: the seed changed and the stored seed is missing, isn't a file or doesn't hash to its name; nothing changes until Git restores it.
 * - `unowned`: the receipt marks a file that was already there, which has no stored seed; never offered.
 */
export type SeedClass = "current" | "replace" | "advance" | "pending" | "dropped" | "blocked" | "unowned";

/** The office's file at a seeded path: its bytes, `missing`, or `other` for anything office won't read as the file (a folder, a link, a path through a link). */
export type OfficeFile = Uint8Array | "missing" | "other";

/**
 * Classifies a seeded path from its receipt, the stored seed's bytes (undefined when not stored),
 * the receipt's package's current seed (undefined when it has none for the path) and the office's
 * file. Pure: sync, check and the seeds commands all decide through it.
 */
export function classifySeed(receipt: Receipt, stored: Uint8Array | undefined, seed: Uint8Array | undefined, file: OfficeFile): SeedClass {
  if (seed === undefined) {
    return "dropped";
  }

  if (!("sha256" in receipt)) {
    return "unowned";
  }
  const wanted = sha256(seed);

  if (wanted === receipt.sha256) {
    return "current";
  }

  // Without the seed office laid down, nothing can show the file is untouched or what changed in it.
  if (stored === undefined || sha256(stored) !== receipt.sha256) {
    return "blocked";
  }

  if (file === "missing") {
    return "advance";
  }

  if (file === "other") {
    return "pending";
  }
  const has = sha256(file);

  if (has === wanted) {
    return "advance";
  }

  return has === receipt.sha256 ? "replace" : "pending";
}

/** The office's file at seeded path `file` (`OfficeFile`). A path office won't handle is `other`. */
const readOfficeFile = Effect.fnUntraced(function* (dir: string, file: string) {
  const fs = yield* FileSystem.FileSystem;

  if ((yield* destinationProblem(dir, file)) !== undefined) {
    return "other";
  }
  const info = yield* entryAt(join(dir, file));

  if (info === undefined) {
    return "missing";
  }

  return info.type === "File" ? yield* fs.readFile(join(dir, file)) : "other";
});

/** A receipted path, classified: the seed its package declares for it now (none when dropped) and the office's file it was decided from. */
export type SeededPath = { file: string; receipt: Receipt; state: SeedClass; seed: Desired | undefined; has: OfficeFile };

/**
 * Reads a receipt's inputs in the office at `dir` and classifies it against what its own package
 * declares: `declared` is the seed declared for `file`, by any package.
 */
export const inspectSeed = Effect.fn("seeds.inspectSeed")(function* (dir: string, file: string, receipt: Receipt, declared: Desired | undefined) {
  const seed = declared?.owner === receipt.package ? declared : undefined;
  const stored = "sha256" in receipt ? yield* readStoredSeed(dir, receipt.sha256) : undefined;
  const has: OfficeFile = yield* readOfficeFile(dir, file);
  const inspected: SeededPath = { file, receipt, state: classifySeed(receipt, stored, seed?.bytes, has), seed, has };

  return inspected;
});

/** Why a `blocked` path's stored seed can't be used, with how to repair it (`restoreAdvice`). */
export const blockedReason = Effect.fn("seeds.blockedReason")(function* (dir: string, receipt: Receipt) {
  // Only a receipt with a hash is ever blocked (classifySeed), and only when its stored seed has a fault.
  if (!("sha256" in receipt)) {
    return "its stored seed can't be read";
  }

  return `the seed office laid down, ${seedStore}/${receipt.sha256}, ${(yield* storedSeedFault(dir, receipt.sha256)) ?? "can't be read"}`;
});

/**
 * Lays down `seed` at a path with no receipt in the office at `dir`, unless something is already
 * there, and records its receipt in `receipts`. The seed is stored first (`storeSeed`), so a
 * receipt never names a seed that isn't stored.
 */
const createSeed = Effect.fnUntraced(function* (dir: string, seed: Desired, receipts: Receipts) {
  const fs = yield* FileSystem.FileSystem;
  const target = join(dir, seed.path);

  if (yield* entryAt(target)) {
    receipts.set(seed.path, { package: seed.owner, existing: true });

    return `kept ${seed.path}, which was already there, instead of package ${seed.owner}'s seed`;
  }

  const hash = sha256(seed.bytes);

  yield* storeSeed(dir, hash, seed.bytes);
  yield* fs.makeDirectory(dirname(target), { recursive: true });
  yield* fs.writeFile(target, seed.bytes, { flag: "wx", mode: seed.mode });
  // The file this run just created takes the seed's mode, whatever the umask.
  yield* fs.chmod(target, seed.mode);
  receipts.set(seed.path, { package: seed.owner, sha256: hash });

  return `created ${seed.path} from package ${seed.owner}`;
});

/**
 * Acts on the receipt for `seed`'s path, which its own package holds, as `classifySeed` says. The
 * new seed is stored before the file is replaced and before its receipt is recorded.
 */
const updateSeed = Effect.fnUntraced(function* (dir: string, seed: Desired, receipt: Receipt, receipts: Receipts) {
  const { state, has } = yield* inspectSeed(dir, seed.path, receipt, seed);
  const name = seed.owner;

  if (state === "pending") {
    return `pending ${seed.path}: package ${name} changed its seed, and the file differs from the seed office laid down; ${seedsCommand("diff", seed.path)}`;
  }

  if (state === "blocked") {
    return `kept ${seed.path}: package ${name} changed its seed, but ${yield* blockedReason(dir, receipt)}`;
  }

  if (state !== "replace" && state !== "advance") {
    return undefined;
  }
  const hash = sha256(seed.bytes);

  yield* storeSeed(dir, hash, seed.bytes);

  if (state === "replace") {
    yield* atomicWrite(join(dir, seed.path), seed.bytes, seed.mode, join(dir, ".office"));
  }
  receipts.set(seed.path, { package: name, sha256: hash });

  if (state === "replace") {
    return `updated ${seed.path} to package ${name}'s new seed, as the file was unchanged`;
  }

  return `recorded package ${name}'s new seed for ${seed.path}, ${has === "missing" ? "which stays deleted" : "which already has it"}`;
});

/**
 * The seeds package's `sync`: lays down every declared seed in the office at `dir`. It reads the
 * receipts and checks every declaration first (`resolveSeeds`), so a problem writes nothing. Then a
 * receipt whose path no package declares, or that another package now declares, is dropped and its
 * file left, whatever is at the path; each declared path with no receipt is created (or marked as
 * already there), and one with its package's receipt is updated as `classifySeed` says. The store's
 * `.gitattributes` is kept before the receipts are written. When a write fails part-way the
 * receipts of the files already written are saved, then it fails naming the path, and saying
 * whether the receipts could be saved. Succeeds with one line per change or report.
 */
export const applySeeds = Effect.fn("seeds.applySeeds")(function* (dir: string, declarations: ReadonlyArray<Entry<Seed>>) {
  const receipts = yield* readReceipts(dir);
  const desired = yield* resolveSeeds(dir, declarations);
  const next: Receipts = new Map(receipts);
  const lines: Array<string> = [];

  for (const [path, receipt] of byPath(receipts)) {
    if (desired.get(path)?.owner === receipt.package) {
      continue;
    }
    next.delete(path);
    lines.push(`left in place: ${path} (package ${receipt.package} no longer seeds it)`);
  }

  let failure: string | undefined;

  for (const [, seed] of byPath(desired)) {
    const receipt = next.get(seed.path);
    const done = yield* Effect.result(receipt === undefined ? createSeed(dir, seed, next) : updateSeed(dir, seed, receipt, next));

    if (Result.isFailure(done)) {
      failure = `package ${seed.owner}'s seed ${seed.path}: ${done.failure.message}`;
      break;
    }

    if (done.success !== undefined) {
      lines.push(done.success);
    }
  }

  const changed = !sameReceipts(receipts, next);
  const failures: Array<string> = [];
  let saved = true;
  const attributes = yield* Effect.result(keepSeedAttributes(dir, changed));

  if (Result.isFailure(attributes)) {
    failures.push(attributes.failure.message);
  } else {
    lines.push(...attributes.success);
  }

  if (changed) {
    const written = yield* Effect.result(writeReceipts(dir, next));

    if (Result.isFailure(written)) {
      saved = false;
      failures.push(`could not save ${receiptsFile}: ${written.failure.message}`);
    }
  }

  if (failure !== undefined) {
    failures.unshift(saved ? `${failure}; the receipts of the files written before it are saved` : failure);
  }

  if (failures.length) {
    return yield* new PackageError({ message: failures.join("; ") });
  }

  return lines;
});

/** Receipts whose stored seed is missing, isn't a file or doesn't hash to its name, one line each. Reads only. */
const storedSeedProblems = (dir: string, receipts: Receipts) => Effect.forEach(byPath(receipts), ([file, receipt]) => Effect.gen(function* () {
  if (!("sha256" in receipt)) {
    return [];
  }
  const fault = yield* storedSeedFault(dir, receipt.sha256);

  return fault === undefined ? [] : [`${file}: its seed ${seedStore}/${receipt.sha256} ${fault}`];
})).pipe(Effect.map(lines => lines.flat()));

/**
 * The seeds package's `check`, which reads only: a failure for a receipts file or declarations sync
 * would stop on; a warning for each stored seed that is missing, not a file or corrupt, for each receipt sync
 * will drop, and one with the count of pending paths.
 */
export const seedProblems = Effect.fn("seeds.seedProblems")(function* (dir: string, declarations: ReadonlyArray<Entry<Seed>>) {
  const read = yield* Effect.result(readReceipts(dir));

  if (Result.isFailure(read)) {
    const failed: Array<Problem> = [{ level: "failed", message: read.failure.message }];

    return failed;
  }

  const receipts = read.success;
  const problems: Array<Problem> = (yield* storedSeedProblems(dir, receipts)).map(line => ({ level: "warning", message: line }));
  const desired = yield* Effect.result(resolveSeeds(dir, declarations));

  if (Result.isFailure(desired)) {
    const stopped: Array<Problem> = [...problems, { level: "failed", message: `office sync stops on the seed declarations: ${desired.failure.message}` }];

    return stopped;
  }

  let pending = 0;

  for (const [file, receipt] of byPath(receipts)) {
    const { state } = yield* inspectSeed(dir, file, receipt, desired.success.get(file));

    if (state === "dropped") {
      problems.push({ level: "warning", message: `${file}: package ${receipt.package} no longer seeds it; office sync drops its receipt and leaves the file` });
    }

    if (state === "pending") {
      pending++;
    }
  }

  if (pending > 0) {
    problems.push({ level: "warning", message: `${pending} ${pending === 1 ? "seed" : "seeds"} pending; office seeds diff` });
  }

  return problems;
});
