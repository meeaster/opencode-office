import { dirname, join } from "node:path";
import { Effect, FileSystem, Schema } from "effect";
import { appliedSpawns } from "../compose/services.ts";
import { machineFolders } from "../machine/paths.ts";
import { atomicWrite } from "../../lib/atomic-write.ts";
import { sha256 } from "../../lib/hash.ts";
import { Name } from "../../schema.ts";
import { absolute, digest, filesystemError, identity, problem, reader, savePrivate } from "../../launcher/records.ts";
import type { Identity } from "../../launcher/records.ts";

const File = Schema.Struct({ path: absolute, sha256: digest });
const Compose = Schema.Struct({
  format: Schema.Literal(2), ...identity, project: Name,
  files: Schema.NonEmptyArray(File), inputs: Schema.Array(File),
  labels: Schema.Array(Schema.String.check(Schema.isPattern(/^[\w.-]+=[\w.-]+$/))),
  url: Schema.optionalKey(Schema.String),
});
export type Compose = typeof Compose.Type;
const compose = reader("compose", Compose, file =>
  `Invalid compose record: stop the old containers with docker compose -p office-<name> down, then delete ${file} (or run office down with the previous release before upgrading)`);
const Timers = Schema.Struct({
  format: Schema.Literal(1), ...identity, folder: absolute,
  owners: Schema.Record(Name, Schema.Array(File)),
});
const timers = reader("timers", Timers);

const file = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  if ((yield* fs.lstat(path)).type !== "File" || (yield* fs.realPath(path)) !== path) {
    return yield* problem(`Refusing redirected native input ${path}`);
  }
  return { path, sha256: sha256(yield* fs.readFile(path)) };
});

function binding({ dir, name, state }: Identity) {
  return { dir, name, state };
}

export const readCompose = Effect.fn("launcher.readCompose")(function* (dir: string) {
  const record = yield* compose(dir);
  if (record && (record.dir !== dir || record.state === dir || record.state.startsWith(dir + "/") ||
      record.project !== `office-${record.name}` || record.labels.some(label => !label.split("=")[1].includes(record.name)))) {
    return yield* problem("Invalid Compose ownership record");
  }
  return record;
});

/** Capture only Office's non-secret interpolation values. Package includes retain the env file references. */
export const recordCompose = Effect.fn("launcher.recordCompose")(function* (
  office: Identity, paths: ReadonlyArray<string>, { url, labels }: { url?: string; labels?: ReadonlyArray<string> } = {},
) {
  const project = `office-${office.name}`;
  const prior = yield* readCompose(office.dir);
  if (prior && (prior.name !== office.name || prior.state !== office.state)) {
    return yield* problem(`Run office down for ${prior.project} before changing the running identity`);
  }
  const includes = paths.filter(path => path.startsWith(join(office.state, "packages") + "/") && path.endsWith("/include.yaml"));
  const inputs = includes.flatMap(path => ["compose.yaml", "settings.env"].map(name => join(dirname(path), name)));
  const owner = join(office.dir, "compose.yaml");
  // Removing the owner's last compose.yaml must still leave a project to shut down.
  const files = yield* Effect.forEach(paths, path => Effect.gen(function* () {
    const input = yield* file(path);
    if (path !== owner) {
      return input;
    }
    const copy = join(office.state, "compose", input.sha256, "compose.yaml");
    yield* atomicWrite(copy, yield* (yield* FileSystem.FileSystem).readFile(path));
    return { ...input, path: copy };
  }));
  const data = {
    ...binding(office), format: 2, project, labels: labels ?? [...(yield* appliedSpawns(office)).values()],
    files, inputs: yield* Effect.forEach(inputs, file), ...url && { url },
  };
  const record = yield* Schema.decodeUnknownEffect(Compose)(data).pipe(Effect.mapError(() => problem("Invalid Compose launch inputs")));
  yield* savePrivate(office.dir, "compose", record);
}, Effect.catchTag("PlatformError", filesystemError));

export const verifyCompose = Effect.fn("launcher.verifyCompose")(function* (record: Compose) {
  for (const input of [...record.files, ...record.inputs]) {
    if ((yield* file(input.path)).sha256 !== input.sha256) {
      return yield* problem(`Compose input changed since up: ${input.path}; restore it before shutdown`);
    }
  }
}, Effect.catchTag("PlatformError", filesystemError));

export const readTimers = Effect.fn("launcher.readTimers")(function* (dir: string) {
  const record = yield* timers(dir);
  if (record) {
    if (record.dir !== dir || record.state === dir || record.state.startsWith(dir + "/") || record.folder !== (yield* machineFolders).systemdUser) {
      return yield* problem("Timer record belongs to a different office or systemd folder");
    }
    for (const [owner, files] of Object.entries(record.owners)) {
      const prefix = join(record.folder, `office-${record.name}-${owner}-`);
      for (let index = 0; index < files.length; index += 2) {
        const timer = files[index].path;
        if (!timer.startsWith(prefix) || !/^[a-zA-Z0-9][\w.-]*\.timer$/.test(timer.slice(prefix.length)) ||
            files[index + 1]?.path !== timer.slice(0, -6) + ".service") {
          return yield* problem(`Invalid timer ownership record for ${owner}`);
        }
      }
    }
  }
  return record;
});

export const recordTimers = Effect.fn("launcher.recordTimers")(function* (office: Identity, owner: string, units: ReadonlyArray<string>) {
  const prior = yield* readTimers(office.dir);
  const folder = (yield* machineFolders).systemdUser;
  if (prior && (prior.name !== office.name || prior.state !== office.state)) {
    return yield* problem("Run office down before changing the timer owner");
  }
  const paths = units.flatMap(unit => [join(folder, unit + ".timer"), join(folder, unit + ".service")]);
  const files = yield* Effect.forEach(paths, file);
  const owners = { ...prior?.owners, [owner]: files };
  yield* savePrivate(office.dir, "timers", { ...binding(office), format: 1, folder, owners });
}, Effect.catchTag("PlatformError", filesystemError));
