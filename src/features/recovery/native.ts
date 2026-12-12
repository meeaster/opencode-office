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
  format: Schema.Literal(1), ...identity, project: Name,
  files: Schema.NonEmptyArray(File), inputs: Schema.Array(File),
  labels: Schema.Array(Schema.String.check(Schema.isPattern(/^[\w.-]+=[\w.-]+$/))),
  image: Schema.NonEmptyString, port: Schema.optionalKey(Schema.String), url: Schema.optionalKey(Schema.String),
});
export type Compose = typeof Compose.Type;
const compose = reader("compose", Compose);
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
  return { dir, name, state, format: 1 } as const;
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
  office: Identity, argv: ReadonlyArray<string>, env: Readonly<Record<string, string | undefined>>, labels?: ReadonlyArray<string>,
) {
  const project = `office-${office.name}`;
  const paths: Array<string> = [];
  let i = 3;
  for (; argv[i] === "-f"; i += 2) {
    paths.push(argv[i + 1]);
  }
  if (argv[0] !== "compose" || argv[1] !== "-p" || argv[2] !== project || argv[i] !== "up" || !paths.length) {
    return yield* problem("Expected Compose project and explicit file inputs before up");
  }
  const prior = yield* readCompose(office.dir);
  if (prior && (prior.name !== office.name || prior.state !== office.state)) {
    return yield* problem(`Run office down for ${prior.project} before changing the running identity`);
  }
  const includes = paths.filter(path => path.startsWith(join(office.state, "packages") + "/") && path.endsWith("/include.yaml"));
  const inputs = includes.flatMap(path => ["compose.yaml", "settings.env"].map(name => join(dirname(path), name)));
  // unpackedCompose evicts earlier versions from the shared cache.
  const files = yield* Effect.forEach(paths, file);
  const base = files[0];
  const copy = join(office.state, "compose", base.sha256, "compose.yaml");
  yield* atomicWrite(copy, yield* (yield* FileSystem.FileSystem).readFile(base.path));
  files[0] = { path: copy, sha256: base.sha256 };
  const data = {
    ...binding(office), project, labels: labels ?? [...(yield* appliedSpawns(office)).values()],
    files, inputs: yield* Effect.forEach(inputs, file),
    image: env.OFFICE_EXECUTOR_IMAGE,
    ...env.OFFICE_OPENCODE_URL && { url: env.OFFICE_OPENCODE_URL },
    ...env.EXECUTOR_PORT && { port: env.EXECUTOR_PORT },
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
  yield* savePrivate(office.dir, "timers", { ...binding(office), folder, owners });
}, Effect.catchTag("PlatformError", filesystemError));
