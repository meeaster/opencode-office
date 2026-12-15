import { basename, dirname, join } from "node:path";
import { Console, Effect, FileSystem, Result, Schema } from "effect";
import { removeFile } from "../../features/machine/owned-files.ts";
import { machineFolders } from "../../features/machine/paths.ts";
import { holdingRecord, readMachine, writeMachine } from "../../features/machine/record.ts";
import type { MachineFile } from "../../features/machine/record.ts";
import { UserSystemd } from "../../features/systemd/user-systemd.ts";
import { ownershipProblem, removeUnit } from "../../features/systemd/user-units.ts";
import { changeText } from "../../lib/change.ts";
import { regularText } from "../../project/policy.ts";
import { Name } from "../../schema.ts";
import { readTimers } from "../../features/recovery/native.ts";
import { digest, filesystemError, forgetPrivate, problem, recordedApplication } from "../../launcher/records.ts";
import type { Identity } from "../../launcher/records.ts";

const receipt = Schema.fromJsonString(Schema.Struct({
  owner: Name, sha256: digest, applied: Schema.optionalKey(digest), invocation: Schema.optionalKey(Schema.NonEmptyString),
}));

export const unitReceipts = Effect.fn("launcher.unitReceipts")(function* (office: Identity) {
  const fs = yield* FileSystem.FileSystem;
  const folder = join(office.state, "systemd");
  const entries = yield* fs.readDirectory(folder).pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed([])));
  const prefix = `office-${office.name}-pkg-`;
  return yield* Effect.forEach(entries, entry => Effect.gen(function* () {
    const path = join(folder, entry);
    const owner = /^([a-z0-9][a-z0-9-]*)\.[a-z0-9][a-z0-9-]{0,47}\.service\.json$/.exec(entry.slice(prefix.length))?.[1];
    const decoded = Schema.decodeUnknownResult(receipt, { onExcessProperty: "error" })(yield* regularText(path));
    if (!entry.startsWith(prefix) || Result.isFailure(decoded) || decoded.success.owner !== owner) {
      return yield* problem(`Invalid package unit receipt: ${path}`);
    }
    return { name: entry.slice(0, -5), path, hash: decoded.success.sha256 };
  }));
}, Effect.catchTag("PlatformError", filesystemError));

const owned = Effect.fnUntraced(function* (path: string, hash: string) {
  const unit = basename(path);
  const state = yield* UserSystemd.use(manager => manager.state(unit));
  const issue = yield* ownershipProblem(dirname(path), unit, hash, state);
  if (issue) {
    return yield* problem(issue);
  }
  return state;
});

export const removeRecordedUnits = Effect.fn("launcher.removeUnits")(function* (office: Identity) {
  const fs = yield* FileSystem.FileSystem;
  const folder = (yield* machineFolders).systemdUser;
  const failures: Array<string> = [];
  for (const { name, path, hash } of yield* unitReceipts(office)) {
    const removed = yield* Effect.result(Effect.gen(function* () {
      yield* owned(join(folder, name), hash);
      yield* removeUnit(folder, name);
      yield* fs.remove(path);
      yield* Console.log(`${name}: removed`);
    }));
    if (Result.isFailure(removed)) {
      failures.push(removed.failure.message);
    }
  }
  if (failures.length) {
    return yield* problem(failures.join("; "));
  }
});

export const removeTimers = Effect.fn("launcher.removeTimers")(function* (dir: string) {
  const record = yield* readTimers(dir);
  if (!record) {
    return;
  }
  const failures: Array<string> = [];
  for (const files of Object.values(record.owners)) {
    for (let i = 0; i < files.length; i += 2) {
      const pair = files.slice(i, i + 2);
      const removed = yield* Effect.result(Effect.gen(function* () {
        for (const { path, sha256 } of pair) {
          yield* owned(path, sha256);
        }
        for (const { path } of pair) {
          yield* removeUnit(record.folder, basename(path));
        }
      }));
      if (Result.isFailure(removed)) {
        failures.push(removed.failure.message);
      }
    }
  }
  if (failures.length) {
    return yield* problem(failures.join("; "));
  }
  yield* forgetPrivate(dir, "timers");
});

export const stopServer = Effect.fn("launcher.stopServer")(function* (dir: string) {
  const record = yield* readMachine();
  if (record?.office.dir !== dir) {
    return;
  }
  for (const file of record.files) {
    if (file.kind === "file" && file.service === "opencode") {
      const state = yield* owned(file.path, file.sha256);
      if (state.fragment === file.path) {
        yield* UserSystemd.use(manager => manager.stop([basename(file.path)]));
      }
    }
  }
});

export const release = Effect.fn("launcher.release")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const folders = yield* machineFolders;
  const record = yield* readMachine();
  if (!record) {
    yield* Console.log("No machine claim to release");
    return;
  }
  if (record.office.dir !== dir) {
    return yield* problem(`This machine belongs to ${record.office.dir}; refusing release from ${dir}`);
  }
  const manager = yield* UserSystemd;
  const applied = yield* recordedApplication(dir, `Cannot release machine: applied record does not match ${dir}; cannot locate its package units to remove`);
  if (applied) {
    yield* removeRecordedUnits(applied);
  }
  const keep: Array<MachineFile> = [];
  const removeServer = Effect.fnUntraced(function* (file: MachineFile) {
    if (file.kind !== "file" || file.service !== "opencode") {
      return false;
    }
    yield* owned(file.path, file.sha256);
    yield* removeUnit(dirname(file.path), basename(file.path));
    return true;
  }, Effect.provideService(UserSystemd, manager));
  for (const file of record.files) {
    const result = yield* removeFile(file, "as office sync --release-machine asked", removeServer);
    if (result.line) {
      yield* Console.log(changeText(result.line));
    }
    if (!result.removed) {
      keep.push(file);
    }
  }
  if (keep.length) {
    yield* writeMachine({ ...record, files: keep });
    return yield* problem(`Unresolved machine files remain in ${folders.machineRecord}; retry office sync --release-machine`);
  }
  yield* fs.remove(folders.machineRecord);
  yield* Console.log(`office ${record.office.name} no longer manages this machine`);
}, holdingRecord, Effect.catchTag("PlatformError", filesystemError));
