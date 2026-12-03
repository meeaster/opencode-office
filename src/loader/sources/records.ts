import { basename, dirname, join } from "node:path";
import { Effect, FileSystem, Result, Schema } from "effect";
import type { PlatformError } from "effect";
import { redactUrl } from "../../../sdk/redact-url.ts";
import { sha256 } from "../../lib/hash.ts";
import { decode, openDecodeOptions, parseJson } from "../../parse.ts";
import { builtinFiles } from "../../tool.ts";

/** Where a pulled-in package records where it came from and the hash of each of its files. */
export const sourceFile = ".source.json";

/** The office's own records in a package folder, left out of its file hashes. */
export const records = [sourceFile];

const Files = Schema.Record(Schema.String, Schema.String);

/** A copy from a repository: where it came from, and when it was copied. */
const RemoteRecord = Schema.Struct({ repo: Schema.String, path: Schema.String, ref: Schema.String, commit: Schema.String, files: Files, copied: Schema.optionalKey(Schema.String) });

/** A built-in copy: the `office` version and commit that wrote it. */
const BuiltinRecord = Schema.Struct({ office: Schema.String, commit: Schema.String, files: Files });

const PackageRecord = Schema.Union([RemoteRecord, BuiltinRecord]);

export type PackageRecord = typeof PackageRecord.Type;

/** Every file under `dir` as a path relative to it, sorted; links aren't followed. */
const filesIn = (dir: string) => Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;

  if (!(yield* fs.exists(dir))) {
    return [];
  }

  const walk = (relativeDir: string): Effect.Effect<Array<string>, PlatformError.PlatformError> => Effect.gen(function* () {
    const entries = yield* fs.readDirectoryEntries(join(dir, relativeDir));

    const nested = yield* Effect.forEach(entries, entry => {
      const path = relativeDir === "" ? entry.name : join(relativeDir, entry.name);

      return entry.type === "Directory" ? walk(path) : Effect.succeed(entry.type === "File" ? [path] : []);
    }, { concurrency: 8 });

    return nested.flat();
  });

  return (yield* walk("")).sort();
});

/** The SHA-256 of each package file, leaving out the office's own records. */
export const fileHashes = Effect.fn("records.fileHashes")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const files = (yield* filesIn(dir)).filter(file => !records.includes(file));
  const hashes = yield* Effect.forEach(files, file => fs.readFile(join(dir, file)).pipe(Effect.map(bytes => [file, sha256(bytes)] as const)), { concurrency: 16 });
  const result: PackageRecord["files"] = Object.fromEntries(hashes);

  return result;
});

// Decoded keeping a byte-order mark, as readFileSync's "utf8" did, which JSON.parse then refuses.
const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });

/** A JSON file checked against `schema`, keys it doesn't declare dropped; a file that can't be read or doesn't parse is an error too. */
function readJson<S extends Schema.ConstraintDecoder<unknown>>(path: string, schema: S): Effect.Effect<Result.Result<S["Type"], Array<string>>, never, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const text = yield* FileSystem.FileSystem.use(fs => fs.readFile(path)).pipe(Effect.map(bytes => utf8.decode(bytes)), Effect.result);

    if (Result.isFailure(text)) {
      return Result.fail([text.failure.message]);
    }
    return Result.flatMap(Result.mapError(parseJson(text.success), (reason) => [reason]), (document) => decode(schema, document, openDecodeOptions));
  });
}

/** The record of a pulled-in package, or undefined for a folder without a readable one. */
export const readRecord = Effect.fn("records.readRecord")(function* (dir: string) {
  const path = join(dir, sourceFile);

  if (!(yield* FileSystem.FileSystem.use(fs => fs.exists(path)).pipe(Effect.orElseSucceed(() => false)))) {
    return undefined;
  }

  const result = yield* readJson(path, PackageRecord);

  return Result.isSuccess(result) ? result.success : undefined;
});

/** Package files that differ from the copy the record describes, each with what happened to it. */
export const localEdits = Effect.fn("records.localEdits")(function* (dir: string, record: Pick<PackageRecord, "files">) {
  const now = yield* fileHashes(dir);

  return [
    ...Object.keys(record.files).flatMap((file) => (!Object.hasOwn(now, file) ? [`${file} (removed)`] : now[file] === record.files[file] ? [] : [`${file} (edited)`])),
    ...Object.keys(now).flatMap((file) => (Object.hasOwn(record.files, file) ? [] : [`${file} (added)`])),
  ];
});

/** What a record says the copy is, for messages. */
export function describeRecord(record: PackageRecord): string {
  return "repo" in record ? `${redactUrl(record.repo)} ${record.path} at ${record.commit.slice(0, 12)} (ref ${record.ref})` : `the built-in copy of office ${record.office} (commit ${record.commit.slice(0, 12)})`;
}

/** How to change a package pulled into the office, which is read-only. */
export const readOnlyNote = "packages in .office/packages/ are read-only: to change one, copy it into packages/<another name>/ and list that instead";

/** Writes one of the office's records in a package folder. */
export const writeJson = Effect.fn("records.writeJson")(function* (path: string, value: PackageRecord) {
  yield* (yield* FileSystem.FileSystem).writeFileString(path, `${JSON.stringify(value, null, 2)}\n`);
});

/**
 * Fills a new copy of the package folder `dir` with `fill`, beside it, then swaps it in, so a
 * failed copy leaves the installed one as it was.
 */
export const replaceFolder = <A, E, R>(dir: string, fill: (staging: string) => Effect.Effect<A, E, R>) => Effect.scoped(Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;

  yield* fs.makeDirectory(dirname(dir), { recursive: true });
  const staging = yield* fs.makeTempDirectoryScoped({ directory: dirname(dir), prefix: `.${basename(dir)}.new-` });
  const result = yield* fill(staging);
  const backup = (yield* fs.exists(dir)) ? yield* fs.makeTempDirectory({ directory: dirname(dir), prefix: `.${basename(dir)}.old-` }) : undefined;

  if (backup) {
    yield* fs.rename(dir, backup);
  }

  yield* fs.rename(staging, dir).pipe(Effect.tapError(() => backup ? fs.rename(backup, dir) : Effect.void));

  if (backup) {
    yield* fs.remove(backup, { recursive: true, force: true });
  }

  return result;
}));

/**
 * Whether a built-in package's file is one of its commands, a file directly in its `bin/`: the
 * executable embeds files without their mode, so these are recognised by where they are.
 */
export const isCommand = (file: string) => file.startsWith("bin/") && !file.slice("bin/".length).includes("/");

/** The commands of the copy in `dir` that can't be run: their mode has no execute bit. */
export const unrunnableCommands = Effect.fn("records.unrunnableCommands")(function* (dir: string, files: Iterable<string>) {
  const fs = yield* FileSystem.FileSystem;
  const found: Array<string> = [];

  for (const file of files) {
    if (isCommand(file) && ((yield* fs.stat(join(dir, file))).mode & 0o111) === 0) {
      found.push(file);
    }
  }

  return found;
});

export const embeddedPackage = Effect.fn("records.embeddedPackage")(function* (name: string) {
  const wanted = yield* builtinFiles(name);
  const hashes = Object.fromEntries([...wanted].map(([file, content]) => [file, sha256(content)]));

  return { wanted, hashes };
});
