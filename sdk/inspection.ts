import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, FileSystem, Schema } from "effect";

const name = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,127}$/));
const fingerprint = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const schedule = Schema.NonEmptyString.check(Schema.isMaxLength(512));
export const InspectionJob = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^(office|package\.[a-z0-9-]+)\.[a-z0-9-]+$/)),
  schedule,
  calendar: Schema.NonEmptyString.check(Schema.isMaxLength(4096)),
  declared: Schema.optionalKey(schedule),
  override: Schema.Boolean,
});
export type InspectionJob = typeof InspectionJob.Type;

export const InspectionPackage = Schema.Struct({
  id: name,
  slot: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[\w.-]{1,128}$/))),
  collection: Schema.String.check(Schema.isPattern(/^(?:@[\w.-]+\/)?[\w.-]+$/)),
  origin: Schema.Literals(["git", "workspace"]),
  commit: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/))),
  digest: Schema.optionalKey(fingerprint),
  requires: Schema.optionalKey(Schema.Array(name)),
  integrations: Schema.optionalKey(Schema.Array(name)),
});
export type InspectionPackage = typeof InspectionPackage.Type;

const selection = {
  fingerprint,
  packages: Schema.Array(InspectionPackage).check(Schema.makeFilter(rows => new Set(rows.map(row => row.id)).size === rows.length)),
  jobs: Schema.Array(InspectionJob),
};
const observed = { format: Schema.Literal(1), time: Schema.Int };
export const Desired = Schema.Union([
  Schema.Struct({ ...observed, ...selection, ok: Schema.Literal(true) }),
  Schema.Struct({
    ...observed, ok: Schema.Literal(false), fingerprint: Schema.optionalKey(fingerprint),
    phase: Schema.Literals(["install", "import", "selection", "validation", "setup", "plan", "sync"]),
  }),
]);
export type Desired = typeof Desired.Type;

export const Synced = Schema.Struct({
  ...observed, ...selection,
  name,
  socketFirewall: Schema.Boolean,
  minimumReleaseAge: Schema.String.check(Schema.isPattern(/^\d+[mhdw]$/)),
  phase: Schema.Literals(["incomplete", "complete"]),
  fullSync: Schema.Literals(["skipped", "failed", "complete"]),
  warnings: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type Synced = typeof Synced.Type;

export const inspectionLimit = 1024 * 1024;

export class InspectionError extends Schema.TaggedError<InspectionError>()("InspectionError", {
  message: Schema.String,
}) {}

export const inspectionFile = Effect.fn("inspection.file")(function* (dir: string, kind: "desired" | "synced") {
  const path = join(dir, ".office/runtime", `${kind}.json`);
  return yield* Effect.try({
    try: () => {
      for (const folder of [join(dir, ".office"), join(dir, ".office/runtime")]) {
        const info = lstatSync(folder, { throwIfNoEntry: false });
        if (info && !info.isDirectory()) {
          throw new Error();
        }
      }
      const info = lstatSync(path, { throwIfNoEntry: false });
      if (info && !info.isFile()) {
        throw new Error();
      }
      return path;
    },
    catch: () => new InspectionError({ message: `Unsafe or unreadable ${kind} projection at ${path}` }),
  });
});

function reader<A>(kind: "desired" | "synced", schema: Schema.Decoder<A>) {
  const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(schema));
  return Effect.fn(`inspection.${kind}`)(function* (dir: string) {
    const path = yield* inspectionFile(dir, kind);
    const text = yield* Effect.try(() => {
      if (lstatSync(path).size > inspectionLimit) {
        throw new Error();
      }
      return readFileSync(path, "utf8");
    });
    return yield* decode(text);
  }, Effect.mapError(() => new InspectionError({ message: `Cannot read ${kind} projection; run office ${kind === "desired" ? "plan" : "sync"}` })));
}

export const readDesired = reader("desired", Desired);
export const readSynced = reader("synced", Synced);

const inputFiles = new Set(["office.ts", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"]);
export const isInputFile = (file: string) => inputFiles.has(file) || /^tsconfig(?:\.[^/]+)?\.json$/.test(file);
export const inputTrees = ["config", "packages", "test/plugin-host"];
const excluded = new Set(["node_modules", ".git", ".office", "target", ".pnpm-store", ".turbo", "coverage"]);

export const inspectionFingerprint = Effect.fn("inspection.fingerprint")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const hash = createHash("sha256");
  const visit = (file: string): Effect.Effect<void, InspectionError> => Effect.gen(function* () {
    const path = join(dir, file);
    const stat = yield* fs.lstat(path);
    hash.update(JSON.stringify([file, stat.type, stat.mode]));
    if (stat.type === "Directory") {
      for (const child of (yield* fs.readDirectory(path)).sort()) {
        if (!excluded.has(child) && !child.endsWith(".tsbuildinfo")) {
          yield* visit(join(file, child));
        }
      }
    } else if (stat.type === "File") {
      const bytes = yield* fs.readFile(path);
      hash.update(`${bytes.length}:`).update(bytes);
    } else {
      return yield* new InspectionError({ message: `Unsupported inspection input: ${file}` });
    }
  }).pipe(Effect.mapError(() => new InspectionError({ message: `Cannot fingerprint ${file}` })));
  const files = (yield* fs.readDirectory(dir)).filter(isInputFile).sort();
  for (const file of [...files, ...inputTrees]) {
    if (yield* fs.exists(join(dir, file))) {
      yield* visit(file);
    }
  }
  return hash.digest("hex");
}, Effect.catchTag("PlatformError", () => Effect.fail(new InspectionError({ message: "Cannot inspect project inputs" }))));
