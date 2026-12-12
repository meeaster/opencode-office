// The seeds package's files in the office, all under `.office/seeds/`, which is committed: the
// stored bytes of every seed a receipt's hash names (`<sha256>`), the receipts (`receipts.json`),
// and a `.gitattributes` that stops Git converting either. Office never deletes a stored seed: a
// merge of two branches can reuse a seed one of them dropped.
import { createHash, randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";

import { Effect, FileSystem, Predicate, Result, Schema } from "effect";
import type { PlatformError } from "effect";
import { PackageError } from "@office/core/sdk";

/** The seed store, office-relative. */
export const seedStore = ".office/seeds";

/** The receipts file, office-relative. */
export const receiptsFile = `${seedStore}/receipts.json`;

/** Stops Git converting the store's files at add and at checkout, so each keeps the bytes its name hashes. */
const seedAttributes = "* -text -filter -ident -working-tree-encoding\n";

/** Where the store's files are staged before their rename: excluded from commits, unlike the store. */
const staging = ".office";

const PackageName = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/));

const Named = Schema.Struct({ package: PackageName });

const Receipt = Schema.Union([
  Schema.Struct({ package: PackageName, sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)) }),
  Schema.Struct({ package: PackageName, existing: Schema.Literal(true) }),
]);

/**
 * A path's receipt: the package that handled it, and either the SHA-256 of the bytes office wrote
 * (office created it) or `existing: true` (a file was already there, so the office owns it).
 */
export type Receipt = typeof Receipt.Type;

const ReceiptsDocument = Schema.Struct({ receipts: Schema.Record(Schema.String, Schema.Unknown) });

/** The receipts, by office-relative path. A Map, so a path named like an Object property is kept as itself. */
export type Receipts = Map<string, Receipt>;

const strict = { onExcessProperty: "error" } as const;

export function sha256(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

const utf8 = (text: string) => new TextEncoder().encode(text);

/**
 * Writes `content` to `path` whole, through a uniquely named file in `staging` and a rename. The
 * staged file gets `mode` exactly, whatever the umask.
 */
export const atomicWrite = Effect.fn("seeds.atomicWrite")(function* (path: string, content: Uint8Array, mode: number, stagingDir: string) {
  const fs = yield* FileSystem.FileSystem;

  yield* fs.makeDirectory(dirname(path), { recursive: true });
  yield* fs.makeDirectory(stagingDir, { recursive: true });
  const temporary = join(stagingDir, `${basename(path)}.${randomBytes(8).toString("hex")}.new`);

  yield* Effect.gen(function* () {
    yield* fs.writeFile(temporary, content, { mode, flag: "wx" });
    yield* fs.chmod(temporary, mode);
    yield* fs.rename(temporary, path);
  }).pipe(Effect.ensuring(Effect.ignore(fs.remove(temporary, { force: true }))));
});

/** `path` as one shell word in a printed command: as it is when plain, single-quoted otherwise. */
function shellWord(path: string): string {
  return /^[\w./@%+=:,-]+$/.test(path) ? path : `'${path.replaceAll("'", `'\\''`)}'`;
}

/**
 * The `office seeds <verb>` command for seeded path `path`, ready to paste. A path that starts with
 * a dash comes after `--`, so the CLI passes it to the command as typed instead of reading it as an
 * option (`--help`, `--office=…`); the seeds commands drop that leading `--`.
 */
export function seedsCommand(verb: "diff" | "settle", path: string): string {
  return `office seeds ${verb} ${path.startsWith("-") ? "-- " : ""}${shellWord(path)}`;
}

/** Whether `path` is a plain office-relative path: no leading slash, `.`, `..` or empty parts, and no backslash, line break or NUL. */
export function plainPath(path: string): boolean {
  return path !== "" && !path.includes("\\") && !/[\n\r\0]/.test(path) && path.split("/").every(part => part !== "" && part !== "." && part !== "..");
}

/** Whether a failed lstat found nothing at the path: none there, or a folder on the way is a file. */
function nothingThere(error: PlatformError.PlatformError): boolean {
  const { reason } = error;

  if (Predicate.isTagged(reason, "NotFound")) {
    return true;
  }

  return Predicate.isTagged(reason, "BadResource") && reason.cause instanceof Error && "code" in reason.cause && reason.cause.code === "ENOTDIR";
}

/** What is at `path`, not following a link; undefined when nothing is, including when a folder on the way is a file. */
export const entryAt = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;

  return yield* fs.lstat(path).pipe(Effect.catchIf(nothingThere, () => Effect.succeed(undefined)));
});

/** One receipt read from the file, or why it isn't one. */
function parseReceipt(path: string, value: unknown): Result.Result<Receipt, string> {
  if (!plainPath(path)) {
    return Result.fail(`${path}: must be a path relative to the office`);
  }

  if (Result.isFailure(Schema.decodeUnknownResult(Named)(value))) {
    return Result.fail(`${path}: must be { package, sha256 } or { package, existing: true }, with a package name`);
  }

  return Schema.decodeUnknownResult(Receipt)(value, strict).pipe(Result.mapError(() => `${path}: must be { package, sha256 } with 64 lowercase hex digits, or { package, existing: true }`));
}

/** The receipts in the receipts file's `text`, or why it isn't valid JSON of the right shape, naming the file. */
export function parseReceipts(text: string): Result.Result<Receipts, string> {
  let json: unknown;

  try {
    json = JSON.parse(text);
  } catch (error) {
    return Result.fail(`${receiptsFile} is not valid JSON: ${error instanceof Error ? error.message : String(error)}; restore it from Git`);
  }

  const document = Schema.decodeUnknownResult(ReceiptsDocument)(json, strict);

  if (Result.isFailure(document)) {
    return Result.fail(`${receiptsFile} is not valid: it must be { "receipts": { "<path>": … } }; restore it from Git`);
  }
  const receipts: Receipts = new Map();
  const problems: Array<string> = [];

  // JSON.parse defines every key as an own property, so `__proto__` is read as a path too.
  for (const [path, value] of Object.entries(document.success.receipts)) {
    const receipt = parseReceipt(path, value);

    if (Result.isFailure(receipt)) {
      problems.push(receipt.failure);
    } else {
      receipts.set(path, receipt.success);
    }
  }

  if (problems.length) {
    return Result.fail(`${receiptsFile} is not valid: ${problems.join("; ")}; restore it from Git`);
  }

  return Result.succeed(receipts);
}

/**
 * The receipts in the office at `dir`; none when the file is missing. Fails naming the file when
 * it is anything but a file, a link too, or isn't valid JSON of the right shape: it is never read
 * as empty.
 */
export const readReceipts = Effect.fn("seeds.readReceipts")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const file = join(dir, receiptsFile);
  const info = yield* entryAt(file).pipe(Effect.mapError(error => new PackageError({ message: error.message })));
  const none: Receipts = new Map();

  if (info === undefined) {
    return none;
  }

  if (info.type !== "File") {
    return yield* new PackageError({ message: `${receiptsFile} is not a file (${info.type === "SymbolicLink" ? "a link" : "a folder or other entry"}); restore it from Git` });
  }
  const text = yield* fs.readFileString(file, "utf8").pipe(Effect.mapError(error => new PackageError({ message: `${receiptsFile} is not valid JSON: ${error.message}; restore it from Git` })));
  const receipts = parseReceipts(text);

  if (Result.isFailure(receipts)) {
    return yield* new PackageError({ message: receipts.failure });
  }

  return receipts.success;
});

/** A map's entries sorted by their path keys: the order of the receipts file and of every listing. */
export function byPath<T>(map: ReadonlyMap<string, T>): Array<[string, T]> {
  return [...map].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
}

/** The receipts file's text: paths sorted, one receipt per line, so a commit's diff shows one line per changed receipt. */
export function renderReceipts(receipts: Receipts): string {
  const lines = byPath(receipts).map(([path, receipt]) => {
    const fields = "sha256" in receipt ? `"sha256": ${JSON.stringify(receipt.sha256)}` : `"existing": true`;

    return `    ${JSON.stringify(path)}: { "package": ${JSON.stringify(receipt.package)}, ${fields} }`;
  });

  return lines.length ? `{\n  "receipts": {\n${lines.join(",\n")}\n  }\n}\n` : `{\n  "receipts": {}\n}\n`;
}

/** Writes the receipts of the office at `dir`, whole by rename. */
export const writeReceipts = Effect.fn("seeds.writeReceipts")(function* (dir: string, receipts: Receipts) {
  yield* atomicWrite(join(dir, receiptsFile), utf8(renderReceipts(receipts)), 0o644, join(dir, staging));
});

/** Whether two receipt maps hold the same receipts. */
export function sameReceipts(left: Receipts, right: Receipts): boolean {
  return renderReceipts(left) === renderReceipts(right);
}

/**
 * How to restore stored seed `hash` from Git or the office's file; sync, check and
 * the seeds commands all give it.
 */
export function restoreAdvice(hash: string): string {
  const stored = `${seedStore}/${hash}`;

  return `restore it from Git (git checkout -- ${stored}) or, if it was never committed, copy the file as office laid it down (for an unchanged file, the office's file) to ${stored}`;
}

type StoredEntry = Uint8Array | "missing" | "not a file";

/** Stored seed `hash` in the office at `dir`: its bytes, `missing`, or `not a file` for a folder, a link or anything else office won't read as one. */
const storedEntry = Effect.fnUntraced(function* (dir: string, hash: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = join(dir, seedStore, hash);
  const info = yield* entryAt(path);
  const entry: StoredEntry = info === undefined ? "missing" : info.type === "File" ? yield* fs.readFile(path) : "not a file";

  return entry;
});

/** The stored seed `hash` in the office at `dir`, or undefined when it isn't stored as a file. */
export const readStoredSeed = Effect.fn("seeds.readStoredSeed")(function* (dir: string, hash: string) {
  const entry = yield* storedEntry(dir, hash);

  return entry === "missing" || entry === "not a file" ? undefined : entry;
});

/** What is wrong with a stored seed's entry for `hash`, and how to repair it, or undefined when nothing is. */
function entryFault(entry: StoredEntry, hash: string): { what: string; repair: string } | undefined {
  if (entry === "missing") {
    return { what: "is missing", repair: restoreAdvice(hash) };
  }

  if (entry === "not a file") {
    return { what: "is not a file", repair: `remove it, then ${restoreAdvice(hash)}` };
  }

  return sha256(entry) === hash ? undefined : { what: "doesn't hash to its name", repair: restoreAdvice(hash) };
}

/**
 * What is wrong with stored seed `hash` in the office at `dir`, with how to repair it: missing, not
 * a file, bytes that don't hash to its name, or nothing.
 */
export const storedSeedFault = Effect.fn("seeds.storedSeedFault")(function* (dir: string, hash: string) {
  const fault = entryFault(yield* storedEntry(dir, hash), hash);

  return fault && `${fault.what}; ${fault.repair}`;
});

/**
 * Keeps `bytes`, whose SHA-256 is `hash`, in the seed store of the office at `dir`, written whole by
 * rename. Only a missing seed is written. One already stored is left as it is; when its bytes don't
 * hash to its name, or it isn't a file, it fails, as it does when the store can't be written,
 * naming the seed's place in the store.
 */
export const storeSeed = Effect.fn("seeds.storeSeed")(function* (dir: string, hash: string, bytes: Uint8Array) {
  const stored = `${seedStore}/${hash}`;

  const fault = yield* Effect.gen(function* () {
    const entry = yield* storedEntry(dir, hash);

    if (entry !== "missing") {
      return entryFault(entry, hash);
    }
    yield* atomicWrite(join(dir, stored), bytes, 0o644, join(dir, staging));
  }).pipe(Effect.mapError(error => new PackageError({ message: `could not store it as ${stored}, so it isn't copied: ${error.message}` })));

  if (fault !== undefined) {
    return yield* new PackageError({ message: `${stored} ${fault.what}, so it isn't copied; ${fault.repair}` });
  }
});

/**
 * Keeps the store's `.gitattributes`, rewriting it when it is missing or differs, once the store of
 * the office at `dir` holds anything else, or when `receipts` says the receipts file is about to be
 * written into it. Succeeds with a line when it wrote it; fails naming it when it can't.
 */
export const keepSeedAttributes = Effect.fn("seeds.keepSeedAttributes")(function* (dir: string, receipts = false) {
  const fs = yield* FileSystem.FileSystem;
  const attributes = `${seedStore}/.gitattributes`;

  const wrote = yield* Effect.gen(function* () {
    if (!receipts && (!(yield* fs.exists(join(dir, seedStore))) || !(yield* fs.readDirectory(join(dir, seedStore))).some(name => name !== ".gitattributes"))) {
      return false;
    }

    if ((yield* fs.exists(join(dir, attributes))) && (yield* fs.readFileString(join(dir, attributes), "utf8")) === seedAttributes) {
      return false;
    }
    yield* atomicWrite(join(dir, attributes), utf8(seedAttributes), 0o644, join(dir, staging));

    return true;
  }).pipe(Effect.mapError(error => new PackageError({ message: `could not write ${attributes}, which stops Git converting stored seeds: ${error.message}` })));

  return wrote ? [`wrote ${attributes}`] : [];
});
