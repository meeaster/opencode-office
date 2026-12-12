// `office seeds diff [<path>]` and `office seeds settle <path>`: what a package changed in a seed
// and what the owner changed in their file, and the record that the owner has dealt with an update.
// Both decide through `classifySeed` (seeds.ts), as sync and check do.
import { basename, join, relative } from "node:path";

import { Console, Effect, FileSystem, Stream } from "effect";
import type { PlatformError } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { PackageError } from "@office/core/sdk";
import type { CommandInputs, Entry } from "@office/core/sdk";
import { seeds } from "./handles.ts";
import type { Seed } from "./handles.ts";
import { blockedReason, inspectSeed, resolveSeeds } from "./seeds.ts";
import type { DesiredSeeds, SeededPath } from "./seeds.ts";
import { byPath, keepSeedAttributes, readReceipts, receiptsFile, seedsCommand, seedStore, sha256, storeSeed, writeReceipts } from "./store.ts";

/** The guidance `seeds diff` prints after both diffs, where the owner's agent decides. */
export const guidance = ["Keep owner deletions deleted, including package rewrites of deleted rules or sections.", "If nothing else applies, leave the file unchanged and settle."];

/** Every receipt in the office at `dir`, classified against the declarations. Reads only. */
const seededPaths = Effect.fnUntraced(function* (dir: string, desired: DesiredSeeds) {
  const receipts = yield* readReceipts(dir);

  return yield* Effect.forEach(byPath(receipts), ([file, receipt]) => inspectSeed(dir, file, receipt, desired.get(file)));
});

/** Seeded path `path`, classified from the receipts as they are now; fails saying why it can't be. */
const seededPath = Effect.fnUntraced(function* (dir: string, desired: DesiredSeeds, path: string) {
  const receipt = (yield* readReceipts(dir)).get(path);

  if (receipt === undefined) {
    return yield* new PackageError({ message: `no package seeded ${path}: ${receiptsFile} has no receipt for it (give the path relative to the office's folder)` });
  }

  return yield* inspectSeed(dir, path, receipt, desired.get(path));
});

const text = (stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>) => Stream.mkString(Stream.decodeText(stream));

const diffFailed = (reason: string) => new PackageError({ message: `git diff --no-index failed: ${reason}` });

/** `git diff --no-index` of two files, run in the office's folder; `/dev/null` stands for a missing one. */
const gitDiff = Effect.fnUntraced(function* (dir: string, from: string, to: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const name = (path: string) => (path === "/dev/null" ? path : relative(dir, path));
  const args = ["-c", "core.quotePath=false", "diff", "--no-index", "--no-color", "--no-ext-diff", "--no-textconv", "--", name(from), name(to)];

  const [stdout, stderr, status] = yield* Effect.scoped(Effect.gen(function* () {
    const git = yield* spawner.spawn(ChildProcess.make("git", args, { cwd: dir }));

    return yield* Effect.all([text(git.stdout), text(git.stderr), git.exitCode], { concurrency: "unbounded" });
  })).pipe(Effect.mapError(error => diffFailed(error.message)));

  // Status 1 means the files differ, not a failure, unless git also complained.
  if (stderr.trim() !== "" || (status !== 0 && status !== 1)) {
    return yield* diffFailed(stderr.trim() || `status ${status}`);
  }

  if (status === 0) {
    return "(no differences)";
  }

  return stdout.trimEnd();
});

/** Where the office's file is for a diff: its path, `/dev/null` when deleted, or undefined when office won't read it. */
function officeSide(dir: string, item: SeededPath): string | undefined {
  if (item.has === "other") {
    return undefined;
  }

  return item.has === "missing" ? "/dev/null" : join(dir, item.file);
}

/**
 * Runs `use` with a file holding the package's seed: its file in the package, or, for a text seed,
 * a temporary file outside the office, removed afterwards.
 */
function withSeedFile<A, E, R>(item: SeededPath, use: (path: string) => Effect.Effect<A, E, R>): Effect.Effect<A, E | PlatformError.PlatformError, R | FileSystem.FileSystem> {
  if (item.seed?.origin !== undefined) {
    return use(item.seed.origin);
  }

  return Effect.scoped(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = join(yield* fs.makeTempDirectoryScoped({ prefix: "office-seed-" }), basename(item.file));

    yield* fs.writeFile(path, item.seed?.bytes ?? new Uint8Array());

    return yield* use(path);
  }));
}

const failedFor = (path: SeededPath, reason: string) => new PackageError({ message: `${path.file}: ${reason}` });

/**
 * `office seeds diff [path]`'s output. Without a path, the pending paths with their packages; with
 * one, for a pending path, what the package changed and what the owner changed, the guidance and
 * the settle command; for a file that was already there, a plain comparison for manual review.
 * Writes nothing in the office. Fails for a path without a receipt, a dropped seed or a missing
 * stored seed.
 */
export const seedsDiff = Effect.fn("seeds.seedsDiff")(function* (dir: string, declarations: ReadonlyArray<Entry<Seed>>, path?: string) {
  const desired = yield* resolveSeeds(dir, declarations);

  if (path === undefined) {
    const pending = (yield* seededPaths(dir, desired)).filter(item => item.state === "pending");

    if (pending.length === 0) {
      return "No seeds are pending.";
    }

    return ["Pending seeds (the package changed its seed, and the file differs from the seed office laid down):", ...pending.map(item => `  ${item.file} (package ${item.receipt.package})`), "", "Show one with office seeds diff <path>."].join("\n");
  }

  const item = yield* seededPath(dir, desired, path);
  const name = item.receipt.package;
  const settle = ["When you have dealt with it:", `  ${seedsCommand("settle", path)}`];

  switch (item.state) {
    case "dropped":
      return yield* failedFor(item, `package ${name} no longer seeds it (office sync drops its receipt and leaves the file)`);
    case "blocked":
      return yield* failedFor(item, `package ${name} changed its seed, but ${yield* blockedReason(dir, item.receipt)}`);
    case "current":
      return `${path} is current: package ${name}'s seed is the one office laid down.`;
    case "replace":
      return `${path} is current: the file is unchanged, so office sync replaces it with package ${name}'s new seed.`;
    case "advance":
      return `${path} is current: the file is deleted or already has package ${name}'s new seed, so office sync records it.`;
    case "unowned": {
      const mine = officeSide(dir, item);

      return [
        `${path} was already there when package ${name} was installed, so office has no seed it laid down to compare with.`,
        "This comparison cannot tell a package addition from an owner deletion; it needs manual review.",
        "",
        `Your file → package ${name}'s seed now:`,
        mine === undefined ? `  ${path} isn't a file office reads.` : yield* withSeedFile(item, seed => gitDiff(dir, mine, seed)),
        "",
        ...settle,
      ].join("\n");
    }

    case "pending": {
      // Only a receipt with a hash is ever pending (classifySeed).
      if (!("sha256" in item.receipt)) {
        return yield* failedFor(item, "its receipt has no seed to compare with");
      }
      const stored = join(dir, seedStore, item.receipt.sha256);
      const mine = officeSide(dir, item);

      return [
        `What package ${name} changed (the seed office laid down → package ${name}'s seed now):`,
        yield* withSeedFile(item, seed => gitDiff(dir, stored, seed)),
        "",
        "What you changed (the seed office laid down → your file):",
        mine === undefined ? `  ${path} isn't a file office reads.` : yield* gitDiff(dir, stored, mine),
        "",
        ...guidance,
        "",
        ...settle,
      ].join("\n");
    }
  }
});

/**
 * `office seeds settle <path>`: stores the package's current seed, ensures the store's
 * `.gitattributes`, then records its SHA-256 in the path's receipt, without touching the office's
 * file. Settling an unchanged file declines sync's replacement. A path already current is left as
 * it is. Fails, changing no receipt, for a path without a receipt, a dropped seed or a missing
 * stored seed. Succeeds with what it did.
 */
export const settleSeed = Effect.fn("seeds.settleSeed")(function* (dir: string, declarations: ReadonlyArray<Entry<Seed>>, path: string) {
  const item = yield* seededPath(dir, yield* resolveSeeds(dir, declarations), path);
  const name = item.receipt.package;

  if (item.state === "dropped" || item.seed === undefined) {
    return yield* failedFor(item, `package ${name} no longer has a seed for it, so there is nothing to settle (office sync drops its receipt and leaves the file)`);
  }

  if (item.state === "blocked") {
    return yield* failedFor(item, `not settled: ${yield* blockedReason(dir, item.receipt)}`);
  }

  if (item.state === "current") {
    return `${path} is current: package ${name}'s seed is the one its receipt names; nothing to settle.`;
  }
  const { bytes } = item.seed;
  const hash = sha256(bytes);

  yield* Effect.gen(function* () {
    yield* storeSeed(dir, hash, bytes);
    // The first seed an office stores, as when settling a file that was already there, needs the store's guard.
    yield* keepSeedAttributes(dir);
  }).pipe(Effect.mapError(error => failedFor(item, `not settled: ${error.message}`)));

  // Read again just before writing, so a receipt another run changed meanwhile is kept.
  const receipts = yield* readReceipts(dir);

  receipts.set(path, { package: name, sha256: hash });
  yield* writeReceipts(dir, receipts);
  const recorded = `settled ${path}: recorded package ${name}'s seed ${hash.slice(0, 12)}, stored as ${seedStore}/${hash}`;
  const commit = `Commit ${seedStore}/.`;

  if (item.state === "replace") {
    return `${recorded}, declining the automatic replacement: the file stays as it is, and office sync won't replace it with this seed. ${commit}`;
  }

  return `${recorded}; the file is unchanged. ${commit}`;
});

/** A seeds command's words, without the `--` a printed command puts before a path that starts with a dash (`seedsCommand`). */
const pathWords = (args: ReadonlyArray<string>) => (args[0] === "--" ? args.slice(1) : args);

/** `office seeds diff [<path>]`. */
export const diffCommand = Effect.fn("seeds.diff")(function* ({ office, entries, args }: CommandInputs) {
  const words = pathWords(args);

  if (words.length > 1) {
    return yield* new PackageError({ message: `usage: office seeds diff [<path>]: one path at most, not ${words.length}` });
  }

  yield* Console.log(yield* seedsDiff(office.dir, entries(seeds), words[0]));
});

/** `office seeds settle <path>`. */
export const settleCommand = Effect.fn("seeds.settle")(function* ({ office, entries, args }: CommandInputs) {
  const words = pathWords(args);

  if (words.length !== 1) {
    return yield* new PackageError({ message: `usage: office seeds settle <path>: exactly one path, not ${words.length}` });
  }

  yield* Console.log(yield* settleSeed(office.dir, entries(seeds), words[0]));
});
