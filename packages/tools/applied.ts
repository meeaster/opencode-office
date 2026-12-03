// The shared tools applied on this machine, as the office records them and a package's script or
// plugin resolves them: `resolveTool(officeRoot, requirement)` is what a handle resolves to. It
// imports only `effect` and Node's built-ins, so Bun runs it as delivered and a plugin bundle leaves
// `effect` to OpenCode, through `@office/tools/applied`. OpenCode gives a plugin no platform
// services, so its reads are Node's, inside named Effects that need no services.
//
// An office's tools folder (in its state folder, never in the office) holds one
// generation per activation, `generations/<id>/`, with the applied record (`applied.json`) and a
// link per exposed executable (`bin/`). `current` is the one link that names the active
// generation: switching it is the activation, so the record and PATH (`current/bin`) never
// disagree. Sync tells scripts where that folder is in `.office/runtime/tools.json`.
//
// An applied executable is ready only while it is the file activation measured: still there,
// inside the tools folder by its real path, with the SHA-256 recorded. Anything else is drift,
// which identifies a changed file, not who published it; nothing else stands in for a drifted tool.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { Effect, Match, Option, Result, Schema } from "effect";

import { compareToolVersions } from "./versions.ts";

/** Why the office's tools records couldn't be read: `path` is the file or link at fault. */
export class AppliedToolsError extends Schema.TaggedError<AppliedToolsError>()("AppliedToolsError", {
  path: Schema.String,
  message: Schema.String,
}) {}

const AppliedExecutable = Schema.Struct({ path: Schema.String, sha256: Schema.String });

/** An executable an applied tool exposes: where it is, and its SHA-256 when activated. */
export type AppliedExecutable = typeof AppliedExecutable.Type;

const AppliedTool = Schema.Struct({
  version: Schema.String,
  identity: Schema.String,
  names: Schema.Array(Schema.String),
  bin: Schema.Record(Schema.String, AppliedExecutable),
});

/** One tool as activated: its version, its identity (its executables' SHA-256 as staged), the names its consumers require it by, and its executables. */
export type AppliedTool = typeof AppliedTool.Type;

/** The active tools by backend-qualified name, and the highest version ever applied of every tool, active or not. */
export type AppliedRecord = { readonly tools: { readonly [name: string]: AppliedTool }; readonly highest: { readonly [name: string]: string } };

/** Where sync says, inside the office, which tools folder its scripts resolve through. Never committed. */
export const toolsLocationPath = ".office/runtime/tools.json";

const ToolsLocation = Schema.Struct({ mode: Schema.Literal("host"), tools: Schema.String });

/** What `toolsLocationPath` holds: the office's tools folder. */
export type ToolsLocation = typeof ToolsLocation.Type;

/** The link naming the active generation. */
export function currentLink(tools: string): string {
  return join(tools, "current");
}

/** The active projection, through the current link: what PATH names. */
export function activeBin(tools: string): string {
  return join(currentLink(tools), "bin");
}

/** The applied record of the active generation, through the current link. */
export function activeRecord(tools: string): string {
  return join(currentLink(tools), "applied.json");
}

/** `read` of `path`, a failure naming it. */
function reading<A>(path: string, read: () => A): Effect.Effect<A, AppliedToolsError> {
  return Effect.try({ try: read, catch: error => new AppliedToolsError({ path, message: `${path} can't be read: ${error instanceof Error ? error.message : String(error)}` }) });
}

const decodeJson = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Unknown));
const decodeRecord = Schema.decodeUnknownResult(Schema.Struct({ tools: Schema.Record(Schema.String, Schema.Unknown), highest: Schema.Record(Schema.String, Schema.String) }));
const decodeTool = Schema.decodeUnknownResult(AppliedTool);
const decodeLocation = Schema.decodeUnknownResult(Schema.fromJsonString(ToolsLocation));

/** The applied record's text checked, or the failure naming `path` when it isn't one. */
function parseRecord(text: string, path: string): Result.Result<AppliedRecord, AppliedToolsError> {
  const notRecord = (why = "") => Result.fail(new AppliedToolsError({ path, message: `${path} isn't the applied tools record${why}` }));
  const document = decodeJson(text);

  if (Result.isFailure(document)) {
    return notRecord(": it isn't JSON");
  }
  const record = decodeRecord(document.success);

  if (Result.isFailure(record)) {
    return notRecord();
  }
  const tools: { [name: string]: AppliedTool } = {};

  for (const [name, value] of Object.entries(record.success.tools)) {
    const tool = decodeTool(value);

    if (Result.isFailure(tool)) {
      return notRecord(`: tool ${name} isn't one`);
    }
    tools[name] = tool.success;
  }

  return Result.succeed({ tools, highest: record.success.highest });
}

/** The active generation's record in `tools`; empty before the first activation. Fails naming the file when it can't be read. */
export const readRecord = Effect.fn("AppliedTools.readRecord")(function* (tools: string): Effect.fn.Return<AppliedRecord, AppliedToolsError> {
  const link = currentLink(tools);
  const current = yield* reading(link, () => lstatSync(link, { throwIfNoEntry: false }));

  if (current === undefined) {
    return { tools: {}, highest: {} };
  }

  if (!current.isSymbolicLink()) {
    return yield* new AppliedToolsError({ path: link, message: `${link} isn't the link office switches between its tool generations; move it aside` });
  }
  const path = activeRecord(tools);

  return yield* Effect.fromResult(parseRecord(yield* reading(path, () => readFileSync(path, "utf8")), path));
});

/** How an applied executable differs from what activation measured: gone, outside the tools folder, or changed to the SHA-256 found. */
export type Drift = { bin: string; path: string; recorded: string } & ({ state: "missing" | "outside" } | { state: "changed"; found: string });

/** How `executable`, exposed as `bin` from the tools folder `tools`, differs from what activation recorded; none while it is that file. */
export const driftOf = Effect.fn("AppliedTools.driftOf")(function* (tools: string, bin: string, executable: AppliedExecutable): Effect.fn.Return<Option.Option<Drift>, AppliedToolsError> {
  const at = { bin, path: executable.path, recorded: executable.sha256 };

  if (!(yield* Effect.sync(() => existsSync(executable.path)))) {
    return Option.some({ ...at, state: "missing" });
  }
  const real = yield* reading(executable.path, () => realpathSync(executable.path));
  const way = relative(yield* reading(tools, () => realpathSync(tools)), real);

  if (way === "" || way === ".." || way.startsWith(`..${sep}`) || way.startsWith(sep)) {
    return Option.some({ ...at, state: "outside" });
  }
  // node:crypto, not effect/crypto's Digest: Digest runs on crypto.subtle, which is asynchronous,
  // and a plugin's transform runs this with Effect.runSync.
  const found = `sha256:${createHash("sha256").update(yield* reading(real, () => readFileSync(real))).digest("hex")}`;

  return found === executable.sha256 ? Option.none() : Option.some({ ...at, state: "changed", found });
});

/** What drift of `tool` at `version` means, for messages: what changed, and that office neither runs nor replaces it. */
export function driftMessage(tool: string, version: string, drift: Drift, tools: string): string {
  const what = Match.value(drift).pipe(Match.discriminatorsExhaustive("state")({
    changed: ({ found, recorded }) => `is ${found}, not the ${recorded} office activated`,
    missing: () => "is missing",
    outside: () => "resolves outside the office's tools folder",
  }));

  return `tool ${tool} ${version}: its applied executable ${drift.bin} at ${drift.path} ${what}; office neither runs a changed tool nor substitutes another copy: restore the file, or move the office's tools folder ${tools} aside for office up to install afresh`;
}

/**
 * What a requirement resolves to on this machine: nothing yet, an applied version below its
 * minimum, the applied executable, or an applied executable that changed since activation, which
 * `message` describes. Only `ready` holds an executable, the only one a caller may run.
 */
export type Resolved =
  | { readonly status: "missing" }
  | { readonly status: "upgrade-pending"; readonly version: string }
  | { readonly status: "ready"; readonly version: string; readonly identity: string; readonly path: string }
  | { readonly status: "drifted"; readonly version: string; readonly identity: string; readonly message: string };

/** A requirement as `tools.require` declares it, with the one executable to resolve. */
export type Wanted = { readonly name: string; readonly minimum: string; readonly bin: string };

/**
 * `wanted` against `record`, the tools folder `tools`'s: its applied executable only when the
 * applied version meets `wanted.minimum` and the file is still the one activation measured; else
 * `drifted`, with the identity activation recorded.
 */
export const resolveIn = Effect.fn("AppliedTools.resolveIn")(function* (record: AppliedRecord, wanted: Wanted, tools: string): Effect.fn.Return<Resolved, AppliedToolsError> {
  const name = record.tools[wanted.name] === undefined ? Object.keys(record.tools).find(key => record.tools[key].names.includes(wanted.name)) : wanted.name;
  const tool = name === undefined ? undefined : record.tools[name];
  const executable = tool?.bin[wanted.bin];

  if (name === undefined || tool === undefined || executable === undefined) {
    return { status: "missing" };
  }

  if ((compareToolVersions(tool.version, wanted.minimum) ?? -1) < 0) {
    return { status: "upgrade-pending", version: tool.version };
  }
  const drift = yield* driftOf(tools, wanted.bin, executable);

  if (Option.isSome(drift)) {
    return { status: "drifted", version: tool.version, identity: tool.identity, message: driftMessage(name, tool.version, drift.value, tools) };
  }

  return { status: "ready", version: tool.version, identity: tool.identity, path: executable.path };
});

/** Where the office in `officeRoot` keeps its tools, as its last sync said; none before one. Fails for a redirected or unreadable file. */
export const readLocation = Effect.fn("AppliedTools.readLocation")(function* (officeRoot: string): Effect.fn.Return<Option.Option<ToolsLocation>, AppliedToolsError> {
  const root = resolve(officeRoot);
  const path = join(root, toolsLocationPath);

  for (const part of [join(root, ".office"), join(root, ".office/runtime")]) {
    const info = yield* reading(part, () => lstatSync(part, { throwIfNoEntry: false }));

    if (info === undefined) {
      return Option.none();
    }

    if (!info.isDirectory()) {
      return yield* new AppliedToolsError({ path: part, message: `${part} is a link or not a folder, so the office's applied tools aren't read through it; move it aside and run office sync` });
    }
  }

  const info = yield* reading(path, () => lstatSync(path, { throwIfNoEntry: false }));

  if (info === undefined) {
    return Option.none();
  }

  if (!info.isFile()) {
    return yield* new AppliedToolsError({ path, message: `${path} is a link or not a regular file; move it aside and run office sync` });
  }
  const location = decodeLocation(yield* reading(path, () => readFileSync(path, "utf8")));

  if (Result.isFailure(location)) {
    return yield* new AppliedToolsError({ path, message: `${path} isn't where the office's tools are; run office sync` });
  }

  return Option.some(location.success);
});

/**
 * What `wanted` resolves to in the office in `officeRoot`: the applied executable of that tool once
 * office up has activated a version at or above `wanted.minimum`. A version below it is
 * `upgrade-pending`, and one changed since activation `drifted`, whatever else is on PATH. Fails
 * naming the file when the office's records can't be read. It needs no services and never waits,
 * so a plugin's synchronous callback can run it with `Effect.runSync`.
 */
export const resolveTool = Effect.fn("AppliedTools.resolveTool")(function* (officeRoot: string, wanted: Wanted): Effect.fn.Return<Resolved, AppliedToolsError> {
  const location = yield* readLocation(officeRoot);

  if (Option.isNone(location)) {
    return { status: "missing" };
  }

  return yield* resolveIn(yield* readRecord(location.value.tools), wanted, location.value.tools);
});
