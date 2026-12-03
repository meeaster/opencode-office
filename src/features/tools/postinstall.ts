import { extname, isAbsolute, join, relative, sep } from "node:path";
import { Effect, FileSystem, Option, Result, Schema } from "effect";

import { driftMessage, driftOf, readRecord, resolveIn } from "../../../packages/tools/applied.ts";
import type { AppliedRecord } from "../../../packages/tools/applied.ts";
import type { Requirement } from "../../../packages/tools/handles.ts";
import { canonicalJson, readAppliedSettings } from "../../../sdk/applied-settings.ts";
import type { GatheredPackage } from "../../gather.ts";
import { atomicWrite } from "../../lib/atomic-write.ts";
import { path as pathVariable } from "../../lib/env.ts";
import { OfficeError } from "../../office.ts";
import type { Office } from "../../office.ts";
import { decode, parseJson } from "../../parse.ts";
import { progress, say, stream, warn } from "../../report/index.ts";
import { projectionPath, toolsState } from "./applied.ts";
import { sha256Hex } from "./download.ts";

const failure = (error: unknown) => new OfficeError({ message: error instanceof Error ? error.message : String(error) });

/** `run`, whose every throw is a reason a postinstall doesn't run. */
const attempt = <A>(run: () => A) => Effect.try({ try: run, catch: failure });

/** What `path` is without following a link, or undefined when nothing is there. */
const lstatIfAny = (path: string) => FileSystem.FileSystem.use(fs => fs.lstat(path)).pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)));

const Receipt = Schema.Record(Schema.String, Schema.String);

const receiptAt = Effect.fnUntraced(function* (office: string, owner: string) {
  const fs = yield* FileSystem.FileSystem;
  const data = join(office, ".office/data", owner);

  for (const directory of [join(office, ".office"), join(office, ".office/data"), data]) {
    const info = yield* lstatIfAny(directory);

    if (info !== undefined && info.type !== "Directory") {
      return yield* failure(`${directory} is a link or not a folder`);
    }
  }

  const path = join(data, ".postinstall.json");
  const info = yield* lstatIfAny(path);

  if (info !== undefined && info.type !== "File") {
    return yield* failure(`${path} is a link or not a regular file`);
  }

  const keys = new Map<string, string>();

  if (info !== undefined) {
    const unreadable = failure(`${path} can't be read as a postinstall receipt; move it aside and retry`);
    const text = yield* fs.readFileString(path).pipe(Effect.mapError(() => unreadable));
    const saved = Result.flatMap(parseJson(text), document => decode(Receipt, document));

    if (Result.isFailure(saved)) {
      return yield* unreadable;
    }

    for (const [tool, key] of Object.entries(saved.success)) {
      keys.set(tool, key);
    }
  }

  return { data, path, keys };
});

const scriptInside = Effect.fnUntraced(function* (root: string, script: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* fs.realPath(join(root, script));
  const rest = relative(yield* fs.realPath(root), path);

  if (rest === "" || rest === ".." || rest.startsWith(`..${sep}`) || isAbsolute(rest) || (yield* fs.stat(path)).type !== "File") {
    return yield* failure(`${script} must be a file inside its package`);
  }

  return path;
});

const ready = Effect.fnUntraced(function* (record: AppliedRecord, state: string, requirement: Requirement, bin: string) {
  const executable = yield* resolveIn(record, { name: requirement.name, minimum: requirement.minimum, bin }, state).pipe(Effect.mapError(error => failure(error.message)));

  if (executable.status === "ready") {
    return executable;
  }

  if (executable.status === "drifted") {
    return yield* failure(executable.message);
  }

  return yield* failure(`${requirement.name} (${bin}) at ${requirement.minimum} or newer isn't applied; run office up${executable.status === "upgrade-pending" ? " --upgrade" : ""}`);
});

const checkedRecord = Effect.fnUntraced(function* (office: Office) {
  const fs = yield* FileSystem.FileSystem;
  const state = toolsState(office);
  const record = yield* readRecord(state).pipe(Effect.mapError(error => failure(error.message)));
  const projection = projectionPath(office);
  const names = new Set((yield* lstatIfAny(projection)) === undefined ? [] : yield* fs.readDirectory(projection));

  for (const [name, tool] of Object.entries(record.tools)) {
    for (const [bin, executable] of Object.entries(tool.bin)) {
      const drift = yield* driftOf(state, bin, executable).pipe(Effect.mapError(error => failure(error.message)));

      if (Option.isSome(drift)) {
        return yield* failure(driftMessage(name, tool.version, drift.value, state));
      }
      const link = join(projection, bin);

      if ((yield* lstatIfAny(link))?.type !== "SymbolicLink" || (yield* fs.readLink(link)) !== executable.path) {
        return yield* failure(`${link} no longer points to the applied ${bin}; restore the link before running postinstall scripts`);
      }
      names.delete(bin);
    }
  }

  if (names.size) {
    return yield* failure(`${projection} contains unrecorded executables: ${[...names].join(", ")}`);
  }

  return record;
}, Effect.catchTag("PlatformError", error => Effect.fail(failure(error.message))));

function writeReceipt({ path, keys }: { path: string; keys: ReadonlyMap<string, string> }) {
  return atomicWrite(path, `${JSON.stringify(Object.fromEntries(keys), null, 2)}\n`);
}

const runScript = Effect.fnUntraced(function* (office: Office, record: AppliedRecord, item: GatheredPackage, requirement: Requirement, script: string, force: boolean) {
  const fs = yield* FileSystem.FileSystem;
  const owner = item.entry.name;
  const tool = yield* ready(record, toolsState(office), requirement, requirement.bin[0]);
  const path = yield* scriptInside(item.dir, script);
  const settings = yield* readAppliedSettings(office.dir, owner).pipe(Effect.mapError(error => failure(error.message)));
  const identity = new TextEncoder().encode(yield* attempt(() => canonicalJson([tool.version, tool.identity, settings])));
  const content = yield* fs.readFile(path);
  const keyed = new Uint8Array(identity.length + content.length);

  keyed.set(identity);
  keyed.set(content, identity.length);
  const key = yield* sha256Hex(keyed);
  const receipt = yield* receiptAt(office.dir, owner);
  const previous = receipt.keys.get(requirement.name);

  if (!force && previous === key) {
    return;
  }

  let runner = "bash";

  if (extname(script) === ".ts") {
    const bun = item.claims.required.find(tool => (tool.name === "bun" || tool.name === "core:bun") && tool.bin.includes("bun"));

    if (bun === undefined) {
      return yield* failure("a .ts postinstall needs this package to require bun");
    }
    runner = (yield* ready(record, toolsState(office), bun, "bun")).path;
  }

  // A failed forced refresh must be eligible for the next ordinary run.
  if (previous === key) {
    receipt.keys.delete(requirement.name);
    yield* writeReceipt(receipt);
  }

  yield* fs.makeDirectory(receipt.data, { recursive: true });
  yield* progress(`running package ${owner}'s postinstall for ${requirement.name}`);

  const result = yield* stream(runner, [path], {
    cwd: office.dir,
    env: {
      ...process.env,
      PATH: [projectionPath(office), yield* pathVariable].filter(Boolean).join(":"),
      OFFICE_TOOL: tool.path,
      OFFICE_ROOT: office.dir,
      OFFICE_PACKAGE_DATA: receipt.data,
    },
  });

  if (result.status !== 0) {
    const detail = result.stderr.trim().split(/\r?\n/).at(-1);

    return yield* failure(`exited ${result.status}${detail ? `: ${detail}` : ""}`);
  }

  const updated = yield* receiptAt(office.dir, owner);

  updated.keys.set(requirement.name, key);
  yield* writeReceipt(updated);
  yield* say(`package ${owner}: tool ${requirement.name} ${tool.version} postinstall ran ${script}`);
}, Effect.catchTag("PlatformError", error => Effect.fail(failure(error.message))));

/** Runs declared host hooks after tool application or on demand. Each failed hook can be retried. */
export const runToolPostinstalls = Effect.fn("postinstall.runToolPostinstalls")(function* (office: Office, packages: ReadonlyArray<GatheredPackage>, { owner, force = false }: { owner?: string; force?: boolean } = {}) {
  const failed = new Set<string>();

  const hooks = packages.flatMap(item => {
    if (owner !== undefined && item.entry.name !== owner) {
      return [];
    }

    return item.claims.required.flatMap(requirement => requirement.postinstall === undefined ? [] : [{ item, requirement, script: requirement.postinstall }]);
  });

  if (!hooks.length) {
    if (owner !== undefined) {
      return yield* failure(`package ${owner} has no tool postinstall in this office`);
    }

    return failed satisfies ReadonlySet<string>;
  }

  const record = yield* Effect.result(checkedRecord(office));

  if (Result.isFailure(record)) {
    yield* warn(`no tool postinstall ran: ${record.failure.message}`);

    return new Set(hooks.map(({ item }) => item.entry.name)) satisfies ReadonlySet<string>;
  }

  for (const { item, requirement, script } of hooks) {
    yield* runScript(office, record.success, item, requirement, script, force).pipe(Effect.catch(error => Effect.gen(function* () {
      yield* warn(`package ${item.entry.name}: tool ${requirement.name} postinstall ${script} failed: ${error.message}`);
      failed.add(item.entry.name);
    })));
  }

  return failed satisfies ReadonlySet<string>;
});
