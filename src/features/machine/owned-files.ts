import { dirname } from "node:path";
import { Effect, FileSystem, Result } from "effect";
import type { PlatformError } from "effect";

import type { GatheredPackage } from "../../gather.ts";
import { failure } from "../../lib/change.ts";
import type { Change } from "../../lib/change.ts";
import { sha256 } from "../../lib/hash.ts";
import { OfficeError } from "../../office.ts";
import type { Office } from "../../office.ts";
import type { ChildProcessSpawner } from "effect/process";
import { machineFolders } from "./paths.ts";
import { claim, holdingRecord, ownedElsewhere, writeMachine } from "./record.ts";
import type { LinkFile, MachineFile, MachineRecord, RealFile } from "./record.ts";

/** A link, a file sync writes, or a file it leaves as recorded for another command to install. */
export type WantedFile = { file: LinkFile; what: string; made: string } | { file: RealFile; what: string; made: string; text: string | undefined };

/** The packages a run gathered, with the selected ones it couldn't read. */
export type MachinePackages = { unread: ReadonlySet<string>; packages: Array<GatheredPackage> };

export type PlanContext = MachinePackages & { office: Office; record: MachineRecord };

export type WantedFiles = { wanted: Array<WantedFile>; problems: Array<string> };

/** One line of `office check` about the machine. */
export type MachineLine = { ok: boolean | "warn"; name: string; detail: string };

/** What a reconciliation hook does: file and process work on this machine. */
export type MachineEffect<A> = Effect.Effect<A, OfficeError, FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner>;

type ReleaseHooks = {
  removeManagedFile: RemoveManagedFile;
  removeEmptyFolders(): MachineEffect<void>;
};

export type Reconciliation = ReleaseHooks & {
  plan(context: PlanContext): MachineEffect<WantedFiles>;
  currentManagedFile(office: Office, file: MachineFile): MachineEffect<boolean>;
  removalReason(office: Office, file: MachineFile): MachineEffect<string>;
  prepareFolders(): MachineEffect<void>;
  syncWithoutConsent(office: Office): MachineEffect<string>;
  afterPlacement(office: Office, lines: ReadonlyArray<Change>, files: ReadonlyArray<MachineFile>): MachineEffect<string | undefined>;
  initialReport(): MachineEffect<Array<MachineLine>>;
  reportWithoutConsent(): MachineEffect<MachineLine>;
  reportDeferredFile(office: Office, file: MachineFile, mode: "record-only" | "wanted"): MachineEffect<MachineLine | undefined>;
  missingDeferredFile(office: Office, file: MachineFile): MachineEffect<string | undefined>;
};

/** A recorded file against what is on disk. */
export type FileState = "present" | "changed" | "missing" | "dangling";

const platformFailure = (error: PlatformError.PlatformError) => Effect.fail(new OfficeError({ message: error.message }));

export const fileState = Effect.fn("machine.fileState")(function* (file: MachineFile) {
  const fs = yield* FileSystem.FileSystem;
  const info = yield* Effect.result(fs.lstat(file.path));

  if (Result.isFailure(info)) {
    return "missing" satisfies FileState;
  }

  if (file.kind === "link") {
    if (info.success.type !== "SymbolicLink" || (yield* fs.readLink(file.path)) !== file.target) {
      return "changed" satisfies FileState;
    }

    return (Result.isSuccess(yield* Effect.result(fs.stat(file.path))) ? "present" : "dangling") satisfies FileState;
  }

  return (info.success.type === "File" && sha256(yield* fs.readFile(file.path)) === file.sha256 ? "present" : "changed") satisfies FileState;
}, Effect.catchTag("PlatformError", platformFailure));

/** Whether anything, a dangling link included, is at `path`. */
export const occupied = Effect.fn("machine.occupied")(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;

  return Result.isSuccess(yield* Effect.result(fs.lstat(path)));
});

/** Whether a recorded file is gone, and what to say about it. */
type Removal = { removed: boolean; line: Change | undefined };

/** True if the feature handled the removal; false to remove an ordinary owned file. */
export type RemoveManagedFile = (file: MachineFile, missing: boolean) => MachineEffect<boolean>;

/** Removes a recorded file that is still as the office wrote it. A changed one stays, reported. */
export const removeFile = Effect.fn("machine.removeFile")(function* (file: MachineFile, why: string, removeManagedFile: RemoveManagedFile) {
  const fs = yield* FileSystem.FileSystem;
  const state = yield* fileState(file);

  if (state === "changed") {
    return { removed: false, line: failure(`FAILED to remove ${file.path}: it changed since office wrote it, so it stays; delete it yourself`) } satisfies Removal;
  }

  const managed = yield* Effect.result(removeManagedFile(file, state === "missing"));

  if (Result.isFailure(managed)) {
    return { removed: false, line: failure(`FAILED to remove ${file.path}: ${managed.failure.message}`) } satisfies Removal;
  }

  if (managed.success) {
    return { removed: true, line: `removed ${file.path}, ${why}` } satisfies Removal;
  }

  if (state === "missing") {
    return { removed: true, line: undefined } satisfies Removal;
  }

  yield* fs.remove(file.path);

  return { removed: true, line: `removed ${file.path}, ${why}` } satisfies Removal;
}, Effect.catchTag("PlatformError", platformFailure));

/** Removes every file the record lists and the record itself, ending this office's management of the machine. */
const release = Effect.fnUntraced(function* (record: MachineRecord, why: string, hooks: ReleaseHooks) {
  const fs = yield* FileSystem.FileSystem;
  const lines: Array<Change> = [];
  const kept: Array<MachineFile> = [];

  for (const file of record.files) {
    const result = yield* removeFile(file, why, hooks.removeManagedFile);

    if (result.line !== undefined) {
      lines.push(result.line);
    }

    if (!result.removed) {
      kept.push(file);
    }
  }

  yield* hooks.removeEmptyFolders();
  const recordPath = (yield* machineFolders).machineRecord;

  if (kept.length > 0) {
    yield* writeMachine({ ...record, files: kept });

    return [...lines, failure(`FAILED to release this machine: ${recordPath} still lists what couldn't be removed; deal with it, then run office sync --release-machine again`)];
  }

  yield* fs.remove(recordPath, { force: true });

  return [...lines, `office ${record.office.name} no longer manages this machine: deleted ${recordPath}; office setup asks again before it writes there`];
});

/** `office sync --release-machine`: removes everything this office wrote on the machine and its consent. */
export const releaseMachine = Effect.fn("machine.releaseMachine")(function* (office: Office, hooks: ReleaseHooks) {
  const current = yield* claim(office);

  if (current.kind === "free") {
    return [`office ${office.name} doesn't manage this machine; nothing to remove`];
  }

  if (current.kind === "other") {
    return [failure(`FAILED: ${ownedElsewhere(current.record, (yield* machineFolders).machineRecord)}`)];
  }

  return yield* release(current.record, "as office sync --release-machine asked", hooks);
}, holdingRecord, Effect.catchTag("PlatformError", platformFailure));

/** What to say about a wanted link, and what the record lists at its path afterwards. */
type Placement = { line: Change | undefined; file: MachineFile | undefined };

/** Writes or links one wanted file in place, its folder made first. */
const make = Effect.fnUntraced(function* (wanted: WantedFile) {
  const fs = yield* FileSystem.FileSystem;

  yield* fs.makeDirectory(dirname(wanted.file.path), { recursive: true });

  if (wanted.file.kind === "link") {
    return yield* fs.symlink(wanted.file.target, wanted.file.path);
  }

  const text = "text" in wanted ? wanted.text : undefined;

  if (text === undefined) {
    return;
  }

  yield* fs.writeFileString(wanted.file.path, text);
  yield* fs.chmod(wanted.file.path, text.startsWith("#!") ? 0o755 : 0o644);
});

/** Whether a recorded file is the wanted one, as it is on disk. */
function same(recorded: MachineFile, wanted: MachineFile): boolean {
  if (recorded.kind === "link") {
    return wanted.kind === "link" && recorded.target === wanted.target;
  }

  return wanted.kind === "file" && recorded.sha256 === wanted.sha256;
}

/** Whether an earlier receipt at this path still matches the wanted file on disk. */
export const stillRecorded = Effect.fn("machine.stillRecorded")(function* (record: MachineRecord, file: MachineFile) {
  for (const prior of record.files) {
    if (prior.path === file.path && same(prior, file) && (yield* fileState(prior)) === "present") {
      return true;
    }
  }

  return false;
});

/**
 * Makes one wanted file: created, rewritten or relinked from what the record says it was, or
 * refused. A file without text is only kept as recorded.
 */
const place = Effect.fnUntraced(function* (wanted: WantedFile, recorded: MachineFile | undefined, recordPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const { file, what } = wanted;
  const verb = file.kind === "link" ? "link" : "write";

  if ("text" in wanted && wanted.text === undefined) {
    return { line: undefined, file: recorded } satisfies Placement;
  }

  if (recorded === undefined) {
    if (yield* occupied(file.path)) {
      return { line: failure(`FAILED to ${verb} ${what}: ${file.path} exists and ${recordPath} doesn't list it, so office leaves it; move it away and run office sync`), file: undefined } satisfies Placement;
    }

    yield* make(wanted);

    return { line: file.kind === "link" ? `linked ${file.path} to ${what}${wanted.made}` : `wrote ${file.path}, ${what}${wanted.made}`, file } satisfies Placement;
  }

  const state = yield* fileState(recorded);

  if (state === "changed") {
    return { line: failure(`FAILED to ${verb} ${what}: ${file.path} changed since office wrote it, so office leaves it; delete it and run office sync`), file: recorded } satisfies Placement;
  }

  if (state === "present" && same(recorded, file)) {
    return { line: undefined, file } satisfies Placement;
  }

  if (state !== "missing") {
    yield* fs.remove(file.path);
  }

  yield* make(wanted);

  const again = state === "missing" ? "restored" : file.kind === "link" ? "relinked" : "rewrote";

  return { line: file.kind === "link" ? `${again} ${file.path} to ${what}` : `${again} ${file.path}, ${what}`, file } satisfies Placement;
});

/**
 * `office sync`'s part on the machine. With consent, it makes the global conf.d hold a link to each
 * of the office's machine-wide files, removes links whose file is gone, and repairs links of an
 * office that moved.
 * Returns one line per change; a refusal starts with FAILED.
 */
export const syncMachine = Effect.fn("machine.syncMachine")(function* (office: Office, hooks: Reconciliation, packages?: MachinePackages) {
  const current = yield* claim(office);

  const recordPath = (yield* machineFolders).machineRecord;

  if (current.kind === "other") {
    return [failure(`FAILED to link this office's tools on the machine: ${ownedElsewhere(current.record, recordPath)}`)];
  }

  if (current.kind === "free") {
    return [yield* hooks.syncWithoutConsent(office)];
  }

  if (packages === undefined) {
    return yield* Effect.die(new Error("linking a host office's machine files needs its gathered packages"));
  }
  const { record, movedFrom } = current;
  const { wanted, problems } = yield* hooks.plan({ office, record, packages: packages.packages, unread: packages.unread });
  const lines: Array<Change> = [...(movedFrom === undefined ? [] : [`office ${office.name} moved from ${movedFrom}; ${recordPath} now names ${office.dir}`]), ...problems.map((problem) => failure(`FAILED ${problem}`))];
  const files: Array<MachineFile> = [];

  for (const file of record.files) {
    if (yield* hooks.currentManagedFile(office, file)) {
      files.push(file);

      continue;
    }

    if (wanted.some((entry) => entry.file.path === file.path)) {
      continue;
    }

    const result = yield* removeFile(file, yield* hooks.removalReason(office, file), hooks.removeManagedFile);

    if (result.line !== undefined) {
      lines.push(result.line);
    }

    if (!result.removed) {
      files.push(file);
    }
  }

  yield* hooks.removeEmptyFolders();
  yield* hooks.prepareFolders();

  for (const entry of wanted) {
    const result = yield* place(entry, record.files.find((file) => file.path === entry.file.path), recordPath);

    if (result.line !== undefined) {
      lines.push(result.line);
    }

    if (result.file !== undefined) {
      files.push(result.file);
    }
  }

  const notice = yield* hooks.afterPlacement(office, lines, files);

  if (notice !== undefined) {
    lines.push(notice);
  }

  const next: MachineRecord = { ...record, office: { name: office.name, dir: office.dir }, files };

  if (JSON.stringify(next) !== JSON.stringify(record)) {
    yield* writeMachine(next);
  }

  return lines;
}, holdingRecord, Effect.catchTag("PlatformError", platformFailure));

/**
 * What `office check` says of the machine: who manages it, and each file the office wrote or wants
 * there. Without `packages` (the gathering was incomplete), what packages want isn't compared; each
 * recorded file is still checked against the record.
 */
export const machineReport = Effect.fn("machine.machineReport")(function* (office: Office, hooks: Reconciliation, packages?: MachinePackages) {
  const current = yield* claim(office);
  const lines = yield* hooks.initialReport();
  const recordPath = (yield* machineFolders).machineRecord;

  if (current.kind === "other") {
    return [...lines, { ok: false, name: "machine", detail: ownedElsewhere(current.record, recordPath) } satisfies MachineLine];
  }

  if (current.kind === "free") {
    return [...lines, yield* hooks.reportWithoutConsent()];
  }

  const { record, movedFrom } = current;

  lines.push(
    movedFrom === undefined
      ? { ok: true, name: "machine", detail: `managed by this office since ${record.consented}, recorded in ${recordPath}` }
      : { ok: false, name: "machine", detail: `the record names ${movedFrom}, where this office was; office sync moves it here and relinks its tools` },
  );

  // Without every package's claims, nothing says which files the office wants now.
  if (packages === undefined) {
    for (const file of record.files) {
      if (yield* hooks.currentManagedFile(office, file)) {
        continue;
      }

      lines.push((yield* hooks.reportDeferredFile(office, file, "record-only")) ?? recordedLine(file, yield* fileState(file)));
    }

    return lines;
  }

  const { wanted, problems } = yield* hooks.plan({ office, record, packages: packages.packages, unread: packages.unread });

  lines.push(...problems.map((problem) => ({ ok: false, name: "machine", detail: problem })));

  for (const file of record.files) {
    if (yield* hooks.currentManagedFile(office, file)) {
      continue;
    }

    const want = wanted.find((entry) => entry.file.path === file.path);

    lines.push((want === undefined ? undefined : yield* hooks.reportDeferredFile(office, file, "wanted")) ?? fileLine(file, yield* fileState(file), want));
  }

  for (const entry of wanted) {
    if (record.files.some((file) => file.path === entry.file.path)) {
      continue;
    }

    const { file } = entry;
    const missing = (yield* hooks.missingDeferredFile(office, file)) ?? (file.kind === "link" ? `not linked yet; office sync links ${entry.what}` : `not written yet; office sync writes ${entry.what}`);

    lines.push({ ok: false, name: `machine ${file.path}`, detail: (yield* occupied(file.path)) ? `exists but isn't in the record, so office won't put ${entry.what} there; move it away` : missing });
  }

  return lines;
});

/** One recorded file's line: present and as wanted, changed, missing, dangling, or no longer wanted. */
function fileLine(file: MachineFile, state: FileState, want: WantedFile | undefined): MachineLine {
  const target = file.kind === "link" ? ` to ${file.target}` : "";
  const stale = want !== undefined && !same(file, want.file);
  const repair = want === undefined ? "removes it" : stale ? (file.kind === "link" && want.file.kind === "link" ? `relinks it to ${want.file.target}` : "rewrites it") : "restores it";
  const done = file.kind === "link" ? `links${target}` : "written";

  const details: Record<FileState, string> = {
    present: want === undefined ? `${done}, which the office no longer wants; office sync ${repair}` : stale ? `${done}, but differs from ${want.what} as office sync writes it now; office sync ${repair}` : `${done}: ${want.what}`,
    changed: `changed since office wrote it${target}; office leaves it: delete it, then office sync`,
    missing: `missing; office sync ${want === undefined ? "drops it from the record" : repair}`,
    dangling: `dangling: ${file.kind === "link" ? file.target : file.path} is gone, so mise skips it silently; office sync ${repair}`,
  };

  return { ok: state === "present" && want !== undefined && !stale, name: `machine ${file.path}`, detail: details[state] };
}

/** One recorded file's line against the record alone: as office wrote it, changed, missing or dangling. */
function recordedLine(file: MachineFile, state: FileState): MachineLine {
  const target = file.kind === "link" ? ` to ${file.target}` : "";

  const details: Record<FileState, string> = {
    present: `${file.kind === "link" ? `links${target}` : "written"}, as office wrote it`,
    changed: `changed since office wrote it${target}; office leaves it: delete it, then office sync`,
    missing: "missing since office wrote it; office sync settles it once every package loads",
    dangling: `dangling: ${file.kind === "link" ? file.target : file.path} is gone, so mise skips it silently; office sync settles it once every package loads`,
  };

  return { ok: state === "present", name: `machine ${file.path}`, detail: details[state] };
}
