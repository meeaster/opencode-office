import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { Effect, FileSystem, Result, Schema, Stream } from "effect";
import { ChildProcess } from "effect/process";
import { atomicWrite } from "../../lib/atomic-write.ts";
import { sha256 } from "../../lib/hash.ts";
import { BundleOutcome, PluginBundleError } from "../../lib/plugin-bundle.ts";
import { OfficeError } from "../../office.ts";
import type { Office } from "../../office.ts";
import { decode, parseJson } from "../../parse.ts";
import { keysAre, Name } from "../../schema.ts";
import { toolPath } from "../../tool.ts";
import { officeFailure, readText, typeAt } from "./files.ts";
import { copyFolder } from "./ownership.ts";

const recordFile = `${copyFolder}/bundles.json`;

const Hashes = Schema.Record(Schema.String, Schema.String);

const digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const BundleRecord = Schema.Struct({
  /** The bundler version, since different versions can output different code. */
  build: Schema.String,
  /** The parts' sources, office-relative. */
  entries: Schema.Array(Schema.String),
  /** Every file bundled, office-relative, by its SHA-256. */
  inputs: Hashes,
  /** Each delivered file by its SHA-256. */
  files: Hashes,
  binding: Schema.optionalKey(Schema.Struct({ key: digest, digest, content: digest })),
});

export type BundleRecord = typeof BundleRecord.Type;

const BundleRecords = Schema.Record(Schema.String, BundleRecord).check(keysAre(Name));

/** The parts of a plugin folder OpenCode loads, as its `Host.resolve` finds them in a folder without package exports: the server's (`server`, else `index`), `tui` and `rpc`, delivered as `index.js`, `tui.js` and `rpc.js`. */
const parts = [["server", "index"], ["tui"], ["rpc"]];

const pluginParts = (directory: string) => {
  const found = new Map<string, string>();

  for (const candidates of parts) {
    for (const part of candidates) {
      const resolved = Result.try(() => Bun.resolveSync(join(directory, part), directory));

      if (Result.isFailure(resolved)) {
        continue;
      }
      const path = relative(directory, resolved.success);

      if (path && path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path)) {
        found.set(part === "server" ? "index.js" : `${part}.js`, resolved.success);
      }
      break;
    }
  }

  return found;
};

const buildIdentity = `bun ${Bun.version}`;

// Bun caches resolution for the life of a process. Start the installed core's bundler in a
// fresh Bun outside the project, then change directory only for office-relative output.
const bundleInChild = Effect.fnUntraced(function* (base: string, entry: string, banner: string, prefix: string) {
  const args = ["--no-install", "--no-env-file", "--config=/dev/null", toolPath("src/lib/plugin-bundle.ts"), base, entry, banner, prefix];
  const child = yield* ChildProcess.make(Bun.isStandaloneExecutable ? "bun" : process.execPath, args, {
    cwd: "/", extendEnv: true, detached: false, stdin: "ignore",
  });
  const [stdout, stderr, status] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode], { concurrency: "unbounded" });
  const parsed = parseJson(stdout);
  const outcome = Result.isSuccess(parsed) ? decode(BundleOutcome, parsed.success) : undefined;

  if (Number(status) !== 0 || outcome === undefined || Result.isFailure(outcome)) {
    return yield* new OfficeError({ message: `bundling ${relative(base, entry)} failed: ${stderr.trim() || `exit status ${status}`}` });
  }

  if ("failure" in outcome.success) {
    return yield* new PluginBundleError({ message: outcome.success.failure });
  }

  return outcome.success;
}, Effect.scoped);

const hashFile = (path: string) => Effect.flatMap(FileSystem.FileSystem, fs => fs.readFile(path)).pipe(Effect.map(sha256));

/**
 * The package's plugin in `directory` bundled, each part as `<part>.js`, with the record of what it
 * was made from. Nothing of the package runs. Fails with `PluginBundleError` naming what can't be
 * bundled.
 */
export const bundlePackagePlugin = Effect.fn("opencode.bundlePackagePlugin")(function* (officeDir: string, name: string, directory: string, prefix: string = "") {
  const found = pluginParts(directory);

  if (found.size === 0) {
    return yield* new PluginBundleError({ message: `${relative(officeDir, directory)} has no index, server, tui or rpc module for OpenCode to load` });
  }
  const banner = `// The ${name} package's plugin, bundled by office sync from ${relative(officeDir, directory)}/. \`office sync\` restores this copy; change the package's.`;
  const files = new Map<string, string>();
  const inputs = new Set<string>();

  for (const [file, source] of found) {
    const bundled = yield* bundleInChild(officeDir, source, banner, file === "index.js" ? prefix : "");

    files.set(file, bundled.text);

    for (const input of bundled.inputs) {
      inputs.add(input);
    }
  }

  const record: BundleRecord = {
    build: buildIdentity,
    entries: [...found.values()].map(source => relative(officeDir, source)),
    inputs: Object.fromEntries(yield* Effect.forEach([...inputs].sort(), input => Effect.map(hashFile(resolve(officeDir, input)), hash => [input, hash] as const))),
    files: Object.fromEntries([...files].map(([file, text]) => [file, sha256(text)])),
  };

  return { files, record };
}, officeFailure);

/** Whether `record` still describes what bundling `directory` would read: the same Bun, parts and inputs. */
export const recordCurrent = Effect.fn("opencode.recordCurrent")(function* (officeDir: string, directory: string, record: BundleRecord) {
  if (record.build !== buildIdentity) {
    return false;
  }

  const entries = [...pluginParts(directory).values()].map(source => relative(officeDir, source));

  if (entries.join("\n") !== record.entries.join("\n")) {
    return false;
  }

  for (const [input, hash] of Object.entries(record.inputs)) {
    const current = yield* hashFile(resolve(officeDir, input)).pipe(Effect.orElseSucceed(() => undefined));

    if (current !== hash) {
      return false;
    }
  }

  return true;
});

/** The paths in the delivered folder `at` that aren't the regular files `files` names with those hashes, or are extra. */
export const deliveredDifferences = Effect.fn("opencode.deliveredDifferences")(function* (at: string, files: Readonly<Record<string, string>>) {
  const fs = yield* FileSystem.FileSystem;

  if ((yield* typeAt(at)) !== "Directory") {
    return Object.keys(files).sort();
  }
  const present = yield* fs.readDirectory(at);
  const differences = present.filter(name => !Object.hasOwn(files, name));

  for (const [name, hash] of Object.entries(files)) {
    const info = yield* fs.lstat(join(at, name)).pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)));

    if (info?.type !== "File" || (info.mode & 0o7777) !== 0o644 || (yield* hashFile(join(at, name))) !== hash) {
      differences.push(name);
    }
  }

  return differences.sort();
}, officeFailure);

const recordPath = Effect.fnUntraced(function* (office: Office) {
  for (const parent of [".office", copyFolder]) {
    const type = yield* typeAt(join(office.dir, parent));

    if (type !== undefined && type !== "Directory") {
      return yield* new OfficeError({ message: `cannot use ${recordFile}: ${parent} is not a real folder` });
    }
  }

  return join(office.dir, recordFile);
});

/** What each delivered bundle was made from. A record that can't be read is none: sync bundles again. */
export const readBundleRecords = Effect.fn("opencode.readBundleRecords")(function* (office: Office) {
  const path = yield* recordPath(office);

  if ((yield* typeAt(path)) !== "File") {
    return new Map<string, BundleRecord>();
  }
  const parsed = parseJson(yield* readText(path));
  const read = Result.isSuccess(parsed) ? decode(BundleRecords, parsed.success) : undefined;

  return new Map(read && Result.isSuccess(read) ? Object.entries(read.success) : []);
}, officeFailure);

export const writeBundleRecords = Effect.fn("opencode.writeBundleRecords")(function* (office: Office, records: ReadonlyMap<string, BundleRecord>) {
  const sorted = Object.fromEntries([...records].sort(([a], [b]) => a.localeCompare(b)));

  yield* atomicWrite(yield* recordPath(office), `${JSON.stringify(sorted, null, 2)}\n`, 0o644);
}, officeFailure);
