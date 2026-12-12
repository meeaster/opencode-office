import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { layer as fileSystem } from "@effect/platform-bun/BunFileSystem";
import { Config, Effect, Exit, FileSystem, Option, Schema } from "effect";
import { generatedFile, generatedValue } from "./generated.ts";

const absolute = Schema.String.check(Schema.makeFilter(path => isAbsolute(path) && resolve(path) === path && path !== "/"));
const name = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/));
const key = Schema.String.check(Schema.isPattern(/^[A-Z][A-Z0-9_]*$/));
const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const args = Schema.Tuple([absolute, name, key]);
const binding = Schema.fromJsonString(Schema.Struct({ machine: digest, generated: Schema.Array(Schema.Tuple([name, key])) }));
const receipt = Schema.fromJsonString(Schema.Struct({
  format: Schema.Literal(1), phase: Schema.Literal("complete"), root: absolute,
  identity: Schema.Struct({ name }), office: Schema.Struct({ state: absolute }),
  deliveries: Schema.Struct({ secrets: digest }),
}));
const sha256 = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const refused = Effect.fail("generated secret unavailable");

const regular = Effect.fnUntraced(function* (path: string, restricted = true) {
  const fs = yield* FileSystem.FileSystem;
  const info = yield* fs.lstat(path);
  if (info.type !== "File" || (yield* fs.realPath(path)) !== path || Option.getOrUndefined(info.uid) !== process.geteuid?.() ||
      Option.getOrUndefined(info.nlink) !== 1n || (info.mode & (restricted ? 0o077 : 0o022))) {
    return yield* refused;
  }
});

// The applied delivery receipt covers the executable and its allowlist together.
const delivery = Effect.fnUntraced(function* (folder: string) {
  const fs = yield* FileSystem.FileSystem;
  const rows: Array<readonly [string, number, string]> = [];
  const folders = [""];
  for (const parent of folders) {
    for (const file of yield* fs.readDirectory(join(folder, parent))) {
      const relative = join(parent, file);
      const path = join(folder, relative);
      const info = yield* fs.lstat(path);
      if (info.type === "Directory") {
        folders.push(relative);
      } else if (info.type === "File") {
        rows.push([relative, info.mode & 0o7777, sha256(yield* fs.readFile(path))]);
      } else {
        return yield* refused;
      }
    }
  }
  return sha256(JSON.stringify(rows.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)));
});

const read = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const [root, owner, variable] = yield* Schema.decodeUnknownEffect(args)(process.argv.slice(2));
  const folder = join(root, ".office/packages/secrets");
  const script = join(folder, "generated.js");
  if (import.meta.path !== script || process.argv[1] !== script) {
    return yield* refused;
  }
  yield* regular(script, false);
  const xdg = yield* Config.String("XDG_STATE_HOME").pipe(Config.withDefault(""));
  const base = isAbsolute(xdg) ? resolve(xdg) : join(homedir(), ".local/state");
  const record = join(base, "office/applied", `${sha256(root)}.json`);
  if (record.startsWith(root + "/")) {
    return yield* refused;
  }
  yield* regular(record);
  const applied = yield* Schema.decodeUnknownEffect(receipt)(yield* fs.readFileString(record));
  const state = applied.office.state;
  if (applied.root !== root || state === root || state.startsWith(root + "/") || applied.deliveries.secrets !== (yield* delivery(folder))) {
    return yield* refused;
  }

  const path = join(folder, "generated.json");
  yield* regular(path);
  const { machine, generated } = yield* Schema.decodeUnknownEffect(binding)(yield* fs.readFileString(path), { onExcessProperty: "error" });
  if (machine !== sha256(JSON.stringify([root, applied.identity.name, state])) || !generated.some(([id, field]) => id === owner && field === variable)) {
    return yield* refused;
  }
  const data = join(state, "data/secrets");
  yield* regular(generatedFile(data, owner));
  return yield* generatedValue(data, owner, variable, true);
});

if (import.meta.main) {
  const result = await Effect.runPromiseExit(read.pipe(Effect.provide(fileSystem)));
  if (Exit.isSuccess(result) && result.value) {
    process.stdout.write(result.value);
  } else {
    process.stderr.write("Generated secret unavailable; check the applied office and run office up.\n");
    process.exitCode = 1;
  }
}
