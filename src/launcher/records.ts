import { dirname, isAbsolute, resolve } from "node:path";
import { Effect, FileSystem, Option, Schema } from "effect";

import { atomicWrite } from "../lib/atomic-write.ts";
import { OfficeError } from "../office-error.ts";
import { privateRecordPath } from "../project/receipt.ts";
import { regularText } from "../project/policy.ts";
import { Name } from "../schema.ts";

export const absolute = Schema.String.check(Schema.makeFilter(value => isAbsolute(value) && value !== "/" && resolve(value) === value));
export const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
export const identity = { dir: absolute, name: Name, state: absolute };
export type Identity = { dir: string; name: string; state: string };
export const problem = (message: string) => new OfficeError({ message });
export const filesystemError = (error: { message: string }) => Effect.fail(problem(error.message));

const location = Effect.fnUntraced(function* (root: string, kind: string) {
  const file = yield* privateRecordPath(root, kind);
  if (!isAbsolute(file) || file.startsWith(root + "/")) {
    return yield* problem("Office records must be kept outside the project");
  }
  return file;
});

export const forgetPrivate = Effect.fn("launcher.forgetPrivate")(function* (root: string, kind: string) {
  yield* (yield* FileSystem.FileSystem).remove(yield* location(root, kind), { force: true });
}, Effect.catchTag("PlatformError", filesystemError));

export const savePrivate = Effect.fn("launcher.savePrivate")(function* (root: string, kind: string, data: unknown) {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* location(root, kind);
  yield* fs.makeDirectory(dirname(file), { recursive: true, mode: 0o700 });
  if ((yield* fs.realPath(dirname(file))) !== dirname(file)) {
    return yield* problem(`Refusing redirected ${kind} record directory`);
  }
  yield* atomicWrite(file, JSON.stringify(data));
}, Effect.catchTag("PlatformError", filesystemError));

export function reader<A>(kind: string, schema: Schema.Decoder<A>, invalid?: (file: string) => string) {
  return Effect.fn(`launcher.read.${kind}`)(function* (root: string) {
    const file = yield* location(root, kind);
    const text = yield* regularText(file);
    if (text === undefined) {
      return undefined;
    }
    const info = yield* (yield* FileSystem.FileSystem).lstat(file);
    if ((info.mode & 0o077) || Option.getOrUndefined(info.uid) !== process.geteuid?.()) {
      return yield* problem(`Unsafe private ${kind} record: ${file}`);
    }
    return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(text).pipe(
      Effect.mapError(() => problem(invalid?.(file) ?? `Invalid ${kind} record: ${file}`)),
    );
  }, Effect.catchTag("PlatformError", filesystemError));
}

// Only the data the launcher needs. The installed evaluator owns declaration and job decoding.
const applied = reader("applied", Schema.Struct({
  format: Schema.Literal(1), root: absolute, phase: Schema.Literals(["complete", "applying"]),
  graph: digest, coreRevision: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/)),
  identity: Schema.Struct({ name: Name }), office: Schema.Struct({ state: absolute }),
  packages: Schema.Array(Schema.Struct({ id: Name })),
}));

export const recordedApplication = Effect.fn("launcher.recordedApplication")(function* (dir: string, mismatch: string = `No matching private applied record for ${dir}; run office sync`) {
  const record = yield* applied(dir);
  if (!record) {
    return undefined;
  }
  if (record.root !== dir || record.office.state === dir || record.office.state.startsWith(dir + "/")) {
    return yield* problem(mismatch);
  }
  return { dir, name: record.identity.name, state: record.office.state, graph: record.graph, coreRevision: record.coreRevision, phase: record.phase, packages: record.packages };
});

export const application = Effect.fn("launcher.application")(function* (dir: string, requireComplete = true) {
  const record = yield* recordedApplication(dir);
  if (!record) {
    return yield* problem(`No matching private applied record for ${dir}; run office sync`);
  }
  if (requireComplete && record.phase !== "complete") {
    return yield* problem("Application incomplete; run office sync");
  }
  return record;
});
