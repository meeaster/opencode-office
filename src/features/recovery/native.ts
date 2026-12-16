import { dirname, join } from "node:path";
import { Effect, FileSystem, Schema } from "effect";
import { appliedSpawns } from "../compose/services.ts";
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
});
export type Compose = typeof Compose.Type;
const compose = reader("compose", Compose, file =>
  `Invalid compose record: stop the old containers with docker compose -p office-<name> down, then delete ${file} (or run office down with the previous release before upgrading)`);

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
  office: Identity, paths: ReadonlyArray<string>, { labels }: { labels?: ReadonlyArray<string> } = {},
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
    files, inputs: yield* Effect.forEach(inputs, file),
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
