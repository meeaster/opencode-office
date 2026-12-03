import { dirname, join } from "node:path";
import { Effect, FileSystem } from "effect";
import { redactUrl } from "../../../sdk/redact-url.ts";
import { pulledFolder } from "../../bound-paths.ts";
import { copyFromRepository } from "../../git.ts";
import { failure } from "../../lib/change.ts";
import type { Change } from "../../lib/change.ts";
import { sha256 } from "../../lib/hash.ts";
import { OfficeError } from "../../office.ts";
import type { Office, PackageEntry } from "../../office.ts";
import { build, buildCommit } from "../../tool.ts";
import { pulledDir } from "./selection.ts";
import type { ResolvedPackage } from "./selection.ts";
import { describeRecord, embeddedPackage, fileHashes, isCommand, localEdits, readOnlyNote, readRecord, records, replaceFolder, sourceFile, unrunnableCommands, writeJson } from "./records.ts";
import type { PackageRecord } from "./records.ts";

export { readRecord, sourceFile } from "./records.ts";

const builtinRecordFor = Effect.fnUntraced(function* (hashes: PackageRecord["files"]) {
  return { office: (yield* build()).version, commit: (yield* buildCommit()).sha, files: hashes } satisfies PackageRecord;
});

export function builtinSource(hashes: PackageRecord["files"]): string {
  return `built-in:${filesDigest(hashes)}`;
}

function filesDigest(hashes: PackageRecord["files"]): string {
  return sha256(JSON.stringify(Object.keys(hashes).sort().map(path => [path, hashes[path]])));
}

/** What a Git selection is: its repository, path and ref. */
export function gitSelection(source: NonNullable<PackageEntry["source"]>) {
  return `git:${sha256(JSON.stringify([source.repo, source.path, source.ref]))}`;
}

const installBuiltinFiles = Effect.fnUntraced(function* (entry: PackageEntry, dir: string, wanted: Map<string, string>, hashes: PackageRecord["files"]) {
  const fs = yield* FileSystem.FileSystem;
  const where = join(".office/packages", entry.name);
  const record = yield* readRecord(dir);
  const builtin = yield* builtinRecordFor(hashes);
  // This executable's copy of the built-in packages, for messages.
  const thisCopy = describeRecord(builtin);

  if ((yield* fs.exists(dir)) && Bun.deepEquals(yield* fileHashes(dir), hashes)) {
    const restored: Array<string> = [];

    for (const file of yield* unrunnableCommands(dir, wanted.keys())) {
      yield* fs.chmod(join(dir, file), 0o755);
      restored.push(`made ${where}/${file} executable again`);
    }

    if (record !== undefined && !("repo" in record) && Bun.deepEquals(record.files, hashes)) {
      return restored;
    }

    yield* writeJson(join(dir, sourceFile), builtin);

    return [...restored, `recorded ${where} as ${thisCopy}`];
  }

  const edits = record === undefined ? [] : yield* localEdits(dir, record);

  yield* replaceFolder(dir, staging => Effect.gen(function* () {
    for (const [file, content] of wanted) {
      yield* fs.makeDirectory(dirname(join(staging, file)), { recursive: true });
      yield* fs.writeFileString(join(staging, file), content, isCommand(file) ? { mode: 0o755 } : undefined);
    }

    yield* writeJson(join(staging, sourceFile), builtin);
  }));

  if (record === undefined) {
    return [`installed ${where}, the built-in ${entry.name} package`];
  }

  if (edits.length > 0) {
    return [`restored ${where}, undoing edits to ${edits.join(", ")}; ${readOnlyNote}`];
  }

  return [`updated ${where} from ${describeRecord(record)} to ${thisCopy}`];
});

const sourceFields = ["repo", "path", "ref"] as const;

type GitSource = Pick<NonNullable<PackageEntry["source"]>, typeof sourceFields[number]>;

export function sourceDifferences(record: GitSource, selected: GitSource) {
  return sourceFields.filter(field => record[field] !== selected[field]);
}

/** A full commit SHA. */
export const fullCommit = /^[a-f0-9]{40}$/i;

/** Whether `commit` is a full SHA, and the one `ref` names when `ref` is a full SHA itself. */
export function verifiedCommit(ref: string, commit: string): boolean {
  return fullCommit.test(commit) && (!fullCommit.test(ref) || ref.toLowerCase() === commit.toLowerCase());
}

/**
 * Copies or updates a package declared with a repository into `.office/packages/<name>/`: it
 * installs a missing one, replaces one whose record differs from the entry's repository, path or
 * ref, and restores one whose files were edited. Returns one line per change; a failure starts
 * with FAILED.
 */
const fetchPackage = Effect.fnUntraced(function* (office: Office, entry: PackageEntry, source: NonNullable<PackageEntry["source"]>, boundCommit?: string, destination?: string) {
  const fs = yield* FileSystem.FileSystem;
  const { name } = entry;
  const dir = destination ?? pulledDir(office, name);
  const where = join(".office/packages", name);
  const record = yield* readRecord(dir);
  const current = record !== undefined && "repo" in record && !sourceDifferences(record, source).length;
  const edits = record === undefined ? [] : yield* localEdits(dir, record);

  const known = current && verifiedCommit(source.ref, record.commit) && (!boundCommit || record.commit === boundCommit);
  const revision = boundCommit ?? (known ? record.commit : source.ref);
  const refuse = (message: string) => Effect.fail(new OfficeError({ message: message }));

  const changes = Effect.gen(function* () {
    if (boundCommit && !verifiedCommit(source.ref, boundCommit)) {
      return yield* refuse(`invalid locked commit ${boundCommit} for ${source.ref}`);
    }

    if (known && edits.length === 0) {
      return [];
    }

    if (!boundCommit && (record === undefined || (current && !known)) && (yield* fs.exists(dir)) && (yield* fs.readDirectory(dir)).length > 0 && !fullCommit.test(source.ref)) {
      return yield* refuse(`cannot repair from ${source.ref} without the recorded commit; restore ${where}/${sourceFile} from office history or pin a full commit SHA`);
    }

    const commit = yield* replaceFolder(dir, staging => Effect.gen(function* () {
      const copied = yield* copyFromRepository({ ...source, ref: revision }, staging);

      if (!verifiedCommit(revision, copied)) {
        return yield* refuse(`expected ${revision}, got ${copied}`);
      }

      // A package shared from another office's packages/ carries that office's records; its
      // records describe that office, not this one.
      for (const file of records) {
        yield* fs.remove(join(staging, file), { force: true });
      }

      yield* writeJson(join(staging, sourceFile), { repo: source.repo, path: source.path, ref: source.ref, commit: copied, files: yield* fileHashes(staging), copied: new Date().toISOString() });

      return copied;
    }));

    if (record === undefined) {
      return [redactUrl(`installed ${where} from ${source.repo} at ${commit}`)];
    }

    if (current && !known) {
      return [`restored ${where} to ${commit} for ${source.ref}; its record named commit ${record.commit}`];
    }

    if (current) {
      return [`restored ${where} to its copy of ${source.ref}${commit === source.ref ? "" : ` (${commit})`}, undoing edits to ${edits.join(", ")}; ${readOnlyNote}`];
    }

    return [`updated ${where} from ${describeRecord(record)} to ${source.ref} (${commit})`];
  });

  return yield* changes.pipe(Effect.catch(error => Effect.succeed([failure(redactUrl(`FAILED ${where} from ${source.repo}:${source.path} @ ${source.ref} (revision ${revision}): ${error.message.trim()}`))])));
});

/** Materialization does no evaluation. All managed peers live at their final paths
 * before a fresh process loads the first definition. */
export const materializePackage = Effect.fn("copies.materializePackage")(function* (office: Office, item: ResolvedPackage, folder: string, bound?: string) {
  const dir = join(folder, item.entry.name);

  if (item.kind === "built-in") {
    const { wanted, hashes } = yield* embeddedPackage(item.entry.name);

    return { changes: yield* installBuiltinFiles(item.entry, dir, wanted, hashes) };
  }

  if (!item.entry.source) {
    return yield* new OfficeError({ message: `missing source for ${item.entry.name}` });
  }

  return { changes: yield* fetchPackage(office, item.entry, item.entry.source, bound, dir) };
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));

/**
 * Removes a pulled-in package whose entry left office.yaml: its folder goes, unless `retained`
 * names a copy kept elsewhere. Returns one line per change.
 */
export const removePackage = Effect.fn("copies.removePackage")(function* (office: Office, name: string, retained?: string) {
  if (!retained) {
    yield* (yield* FileSystem.FileSystem).remove(pulledDir(office, name), { recursive: true });
  }

  return [`removed ${join(pulledFolder, name)}/, which office.yaml no longer lists`];
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));

/** A pulled-in copy must match its record; a local package isn't checked. Fails with what is wrong. */
export const verifyCopy = Effect.fn("copies.verifyCopy")(function* ({ kind, entry, dir }: ResolvedPackage) {
  if (kind === "local") {
    return;
  }

  const record = yield* readRecord(dir);
  const refuse = (message: string) => Effect.fail(new OfficeError({ message }));

  if (record === undefined) {
    return yield* refuse(`no readable ${sourceFile}; ${kind === "built-in" ? "office sync restores the built-in copy" : "restore it from office history or run office sync with an exact pin"}`);
  }

  if (kind === "built-in" && "repo" in record) {
    return yield* refuse("the installed copy is remote, not built-in; run office sync");
  }

  if (kind === "remote" && !("repo" in record && entry.source && !sourceDifferences(record, entry.source).length)) {
    return yield* refuse("the installed copy is not from the selected source and ref; run office sync");
  }

  if ("repo" in record && !verifiedCommit(record.ref, record.commit)) {
    return yield* refuse(`invalid recorded commit ${record.commit} for ${record.ref}; run office sync`);
  }

  const edits = yield* localEdits(dir, record);

  if (edits.length > 0) {
    return yield* refuse(`package files edited: ${edits.join(", ")}; office sync restores them`);
  }

  return record;
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));
