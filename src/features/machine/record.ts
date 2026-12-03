import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { Clock, Context, Effect, FileSystem, Result, Schema, SchemaGetter, Semaphore } from "effect";

import { atomicWrite } from "../../lib/atomic-write.ts";
import { sha256 } from "../../lib/hash.ts";
import { OfficeError, readConfig } from "../../office.ts";
import type { Office } from "../../office.ts";
import { decode } from "../../parse.ts";
import { looseStruct } from "../../schema.ts";
import { HostVariable } from "../../loader/sources/manifest-schema.ts";
import { machineFolders } from "./paths.ts";

const Absolute = Schema.String.check(Schema.makeFilter((path) => path.startsWith("/"), { message: "must be an absolute path" }));

const owned = { path: Absolute, package: Schema.NullOr(Schema.String) };

const contributionFields = { name: Schema.String, path: Schema.mutable(Schema.Array(Absolute)), variables: Schema.mutable(Schema.Array(Schema.mutable(Schema.Tuple([HostVariable, Schema.String])))) };

// The record decodes strictly, but a contribution drops the keys it doesn't declare, as it always has.
const Contribution = looseStruct(contributionFields).pipe(
  Schema.decodeTo(Schema.toType(Schema.Struct(contributionFields)), {
    decode: SchemaGetter.transform(({ name, path, variables }) => ({ name, path, variables })),
    encode: SchemaGetter.transform((value) => value),
  }),
);

const MachineFile = Schema.Union([
  // A symbolic link to a file in the office.
  Schema.Struct({ kind: Schema.Literal("link"), ...owned, target: Absolute }),
  // A real file the office wrote, starting with its marker line.
  Schema.Struct({ kind: Schema.Literal("file"), ...owned, sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)), service: Schema.optionalKey(Schema.Literal("opencode")), program: Schema.optionalKey(Absolute),
    contributions: Schema.optionalKey(Schema.mutable(Schema.Array(Contribution))),
  }),
]);

const MachineRecord = Schema.Struct({
  office: Schema.Struct({ name: Schema.String, dir: Absolute }),
  /** When the user agreed to this office managing the machine. */
  consented: Schema.String,
  files: Schema.mutable(Schema.Array(MachineFile)),
});

export type MachineFile = typeof MachineFile.Type;

export type LinkFile = Extract<MachineFile, { kind: "link" }>;

export type RealFile = Extract<MachineFile, { kind: "file" }>;

export type MachineRecord = typeof MachineRecord.Type;

const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });

/** The machine record, or undefined when no office manages this machine. */
export const readMachine = Effect.fn("machine.readMachine")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = (yield* machineFolders).machineRecord;
  const bytes = yield* fs.readFile(path).pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)));

  if (bytes === undefined) {
    return undefined;
  }

  return yield* Effect.fromResult(parseRecord(utf8.decode(bytes), path));
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));

const parseJson = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Unknown));

/** A machine record's text, read from `path`, or the failure naming it. */
function parseRecord(text: string, path: string): Result.Result<MachineRecord, OfficeError> {
  const data = parseJson(text);

  if (Result.isFailure(data)) {
    return Result.fail(new OfficeError({ message: `${path} is not JSON; fix or delete it` }));
  }
  const result = decode(MachineRecord, data.success);

  if (Result.isFailure(result)) {
    return Result.fail(new OfficeError({ message: `${path} is not a machine record office can read: ${result.failure.join("; ")}; fix or delete it` }));
  }

  return Result.succeed(result.success);
}

// These bytes authorize a shell at unit startup. Check the open file, not a prior stat of its
// pathname. Not FileSystem: its open takes no O_NONBLOCK, which lets us refuse a FIFO without
// hanging the unit.
const readLaunchFile = (path: string): Effect.Effect<Buffer | undefined, OfficeError> => Effect.acquireUseRelease(
  Effect.try({
    try: () => openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK),
    catch: (error) => error instanceof Error && "code" in error && error.code === "ENOENT" ? undefined : new OfficeError({ message: `cannot open ${path} as a regular host service file (symlinks are not followed); check ownership and permissions` }),
  }).pipe(Effect.catch((error) => error === undefined ? Effect.succeed(undefined) : Effect.fail(error))),
  (fd) => fd === undefined ? Effect.succeed(undefined) : Effect.gen(function* () {
    const stat = fstatSync(fd);

    if (!stat.isFile() || stat.uid !== process.geteuid?.() || !(stat.mode & 0o400) || (stat.mode & 0o022)) {
      return yield* new OfficeError({ message: `unsafe host service file ${path}: expected a user-owned readable regular file without group or other write permission` });
    }

    return readFileSync(fd);
  }),
  (fd) => fd === undefined ? Effect.void : Effect.sync(() => closeSync(fd)),
);

/** Compare the installed identity, even after a rename or release. Never discover an office here. */
export const serviceEnvironment = Effect.fn("machine.serviceEnvironment")(function* (office: MachineRecord["office"]) {
  const folders = yield* machineFolders;
  const recordPath = folders.machineRecord;
  const text = yield* readLaunchFile(recordPath);

  if (!text) {
    return "";
  }
  const record = yield* Effect.fromResult(parseRecord(text.toString("utf8"), recordPath));

  if (record.office.dir !== office.dir || record.office.name !== office.name) {
    return "";
  }
  const path = folders.envFile;
  const matches = record.files.filter(entry => entry.path === path);
  const [file] = matches;

  if (matches.length === 1 && file?.kind === "file" && file.package === null && file.service === undefined) {
    const bytes = yield* readLaunchFile(path);

    if (bytes && sha256(bytes) === file.sha256) {
      return bytes.toString("utf8");
    }
  }

  return yield* new OfficeError({ message: `the claimed host environment ${path} is missing, changed or unrecorded; check machine ownership and run office sync` });
});

// One read-modify-write of the record at a time among this process's fibers: an operation that
// checks the record, changes the machine and writes the record back holds it throughout. A writer
// it calls takes the lock again, so the lock is reentrant within the fiber that holds it.
const recordLock = Semaphore.makeUnsafe(1);

const HoldingRecord = Context.Reference<boolean>("office/machine/HoldingRecord", { defaultValue: () => false });

/** Runs `effect`, which reads the record and writes it back, with no other such effect of this process in between. */
export function holdingRecord<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
  return Effect.gen(function* () {
    if (yield* HoldingRecord) {
      return yield* effect;
    }

    return yield* recordLock.withPermits(1)(Effect.provideService(effect, HoldingRecord, true));
  });
}

/** This record authorizes host launches; don't make it group-writable even under umask 002. */
export const writeMachine = Effect.fn("machine.writeMachine")(function* (record: MachineRecord) {
  const { machineRecord } = yield* machineFolders;

  yield* atomicWrite(machineRecord, `${JSON.stringify(record, null, 2)}\n`);
}, holdingRecord);

/**
 * Whose machine this is, for `office`: no office's yet, this office's (possibly from the folder it
 * moved from), or another office's.
 */
export type Claim = { kind: "free" } | { kind: "ours"; record: MachineRecord; movedFrom: string | undefined } | { kind: "other"; record: MachineRecord };

/** Whether `dir` holds an office named `name`: one whose config doesn't read holds none. */
function officeAt(dir: string, name: string): Effect.Effect<boolean, never, FileSystem.FileSystem> {
  return readConfig(dir).pipe(Effect.map(config => config.name === name), Effect.orElseSucceed(() => false));
}

export const claim = Effect.fn("machine.claim")(function* (office: Office) {
  const record = yield* readMachine();

  if (record === undefined) {
    return { kind: "free" } satisfies Claim;
  }

  if (record.office.dir === office.dir) {
    return { kind: "ours", record, movedFrom: undefined } satisfies Claim;
  }

  // The same office in a new folder, when the old folder no longer holds it; a copy beside it is another office.
  if (record.office.name === office.name && !(yield* officeAt(record.office.dir, office.name))) {
    return { kind: "ours", record, movedFrom: record.office.dir } satisfies Claim;
  }

  return { kind: "other", record } satisfies Claim;
});

/** Why another office's machine refuses this one, for messages; `recordPath` is where the record is. */
export function ownedElsewhere(record: MachineRecord, recordPath: string): string {
  return `this machine is managed by office ${record.office.name} in ${record.office.dir} (${recordPath}), and a machine has one managing office; run office sync --release-machine in that one`;
}

/** The command that gives consent, for messages. */
export const consentCommand = "office setup (unattended: office setup --manage-machine)";


/**
 * Records the user's yes: this office now manages the machine. Refuses when another office does;
 * a moved office keeps its entries, which the next sync relinks.
 */
export const grantConsent = Effect.fn("machine.grantConsent")(function* (office: Office, grantedMessage: string) {
  const current = yield* claim(office);
  const { machineRecord } = yield* machineFolders;

  if (current.kind === "other") {
    return yield* new OfficeError({ message: ownedElsewhere(current.record, machineRecord) });
  }

  if (current.kind === "ours") {
    return `office ${office.name} already manages this machine (${machineRecord})`;
  }

  const consented = new Date(yield* Clock.currentTimeMillis).toISOString();

  yield* writeMachine({ office: { name: office.name, dir: office.dir }, consented, files: [] });

  return grantedMessage;
}, holdingRecord);

/** Replaces the previous receipt (all entries at this path when no receipt was selected), appending the new one. */
export const replaceReceipt = Effect.fn("machine.replaceReceipt")(function* (record: MachineRecord, file: MachineFile, previous?: MachineFile) {
  const files = record.files.filter((entry) => previous === undefined ? entry.path !== file.path : entry !== previous);

  yield* writeMachine({ ...record, files: [...files, file] });
}, holdingRecord);

/** Removes one receipt from this snapshot and returns the snapshot for the next removal. */
export const removeReceipt = Effect.fn("machine.removeReceipt")(function* (record: MachineRecord, file: MachineFile) {
  const next = { ...record, files: record.files.filter((entry) => entry !== file) };

  yield* writeMachine(next);

  return next;
}, holdingRecord);
