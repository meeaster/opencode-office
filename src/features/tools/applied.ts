// What is active on this machine for the office's shared tools, in the office's state folder,
// never in the office. The on-disk layout and its reading are `@office/tools/applied`'s
// (packages/tools/applied.ts), which scripts resolve handles through; this module writes it.
//
// Only activation writes, once for every change it makes: it prepares a new generation (the
// applied record and a link per exposed executable) and switches the one `current` link to it.
// The record and PATH (`current/bin`) are the same activation, before and after the switch.
// Desired pins in office.lock never reach either.
import { basename, join, relative } from "node:path";

import { Effect, FileSystem, Option } from "effect";
import type { PlatformError } from "effect";

import { activeBin, currentLink, driftMessage, driftOf, readRecord, toolsLocationPath } from "../../../packages/tools/applied.ts";
import type { AppliedRecord, AppliedTool, ToolsLocation } from "../../../packages/tools/applied.ts";
import { OfficeError } from "../../office.ts";
import type { Office } from "../../office.ts";
import { atomicWrite } from "../../lib/atomic-write.ts";

export { toolsLocationPath };
export type { AppliedExecutable, AppliedTool } from "../../../packages/tools/applied.ts";

/** The applied tools, and the highest version ever applied of each tool. */
export type Applied = { tools: Map<string, AppliedTool>; highest: Map<string, string> };

/** The office's folder of tool state on this machine. */
export function toolsState(office: Pick<Office, "state">): string {
  return join(office.state, "tools");
}

/** The active projection, as PATH names it: one link per exposed executable, through the current generation. */
export function projectionPath(office: Pick<Office, "state">): string {
  return activeBin(toolsState(office));
}

const notFound = <A, R>(effect: Effect.Effect<A, PlatformError.PlatformError, R>) => effect.pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)));

/**
 * `path`, a folder of the office's tool state, made when missing; fails when it is a link or not
 * a folder, so nothing office writes or removes there is redirected elsewhere.
 */
export const ownedFolder = Effect.fn("applied.ownedFolder")(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;

  yield* fs.makeDirectory(path, { recursive: true });

  if ((yield* fs.lstat(path)).type !== "Directory") {
    return yield* new OfficeError({ message: `${path} is a link or not a folder, so office doesn't write its tools there; move it aside` });
  }

  return path;
}, Effect.catchTag("PlatformError", (error) => Effect.fail(new OfficeError({ message: error.message }))));

/** The applied tools; empty before the first activation. Fails naming the file when it can't be read. */
export const readApplied = Effect.fn("applied.readApplied")(function* (office: Pick<Office, "state">) {
  const record = yield* readRecord(toolsState(office));

  return { tools: new Map(Object.entries(record.tools)), highest: new Map(Object.entries(record.highest)) } satisfies Applied;
}, Effect.catchTag("AppliedToolsError", error => Effect.fail(new OfficeError({ message: error.message }))));

function sorted<T>(map: ReadonlyMap<string, T>): Record<string, T> {
  return Object.fromEntries([...map].toSorted(([a], [b]) => a.localeCompare(b)));
}

// A generation's folder name, as activation makes it.
const generationName = /^g-[A-Za-z0-9]+$/;

/**
 * Activates `applied`: prepares a generation holding its record and a link per exposed executable,
 * switches `current` to it in one rename, then removes the generation it replaced. Only a folder
 * this module made, inside the generations folder, is ever removed.
 */
export const activate = Effect.fn("applied.activate")(function* (office: Pick<Office, "state">, applied: Applied) {
  const fs = yield* FileSystem.FileSystem;
  const tools = yield* ownedFolder(toolsState(office));
  const generations = yield* ownedFolder(join(tools, "generations"));
  const link = currentLink(tools);
  const current = yield* fs.lstat(link).pipe(notFound);

  if (current !== undefined && current.type !== "SymbolicLink") {
    return yield* new OfficeError({ message: `${link} isn't the link office switches between its tool generations; move it aside` });
  }
  const previous = current === undefined ? undefined : yield* fs.readLink(link);
  const folder = yield* fs.makeTempDirectory({ directory: generations, prefix: "g-" });
  const bin = join(folder, "bin");
  const record: AppliedRecord = { tools: sorted(applied.tools), highest: sorted(applied.highest) };

  yield* fs.makeDirectory(bin);

  for (const tool of applied.tools.values()) {
    for (const [name, executable] of Object.entries(tool.bin)) {
      yield* fs.symlink(executable.path, join(bin, name));
    }
  }

  yield* fs.writeFileString(join(folder, "applied.json"), `${JSON.stringify(record, null, 2)}\n`, { mode: 0o644 });
  const next = join(tools, `current.${basename(folder)}`);

  yield* fs.symlink(relative(tools, folder), next);
  yield* fs.rename(next, link);

  if (previous === undefined) {
    return;
  }
  const replaced = join(tools, previous);

  if (relative(generations, replaced) === basename(replaced) && generationName.test(basename(replaced)) && (yield* fs.lstat(replaced).pipe(notFound))?.type === "Directory") {
    yield* fs.remove(replaced, { recursive: true, force: true });
  }
}, Effect.catchTag("PlatformError", (error) => Effect.fail(new OfficeError({ message: error.message }))));

/**
 * The applied executable `bin` of the office's shared tools, with its tool's version;
 * undefined when none is applied. Fails, naming the drift, when that executable isn't the file
 * activation measured, so no other copy is used in its place.
 */
export const appliedExecutable = Effect.fn("applied.appliedExecutable")(function* (office: Pick<Office, "state" | "opencode">, bin: string) {
  const tools = toolsState(office);

  for (const [name, tool] of (yield* readApplied(office)).tools) {
    const executable = tool.bin[bin];

    if (executable === undefined) {
      continue;
    }
    const drift = yield* driftOf(tools, bin, executable);

    if (Option.isSome(drift)) {
      return yield* new OfficeError({ message: driftMessage(name, tool.version, drift.value, tools) });
    }

    return { path: executable.path, version: tool.version };
  }

  return undefined;
}, Effect.catchTag("AppliedToolsError", error => Effect.fail(new OfficeError({ message: error.message }))));

/** Tells the office's scripts where its tools are (`@office/tools/applied`); writes only when that changes. */
export const publishToolsLocation = Effect.fn("applied.publishToolsLocation")(function* (office: Pick<Office, "dir" | "state" | "opencode">) {
  const fs = yield* FileSystem.FileSystem;
  const location: ToolsLocation = { mode: "host", tools: toolsState(office) };
  const text = `${JSON.stringify(location)}\n`;
  const path = join(office.dir, toolsLocationPath);
  const info = yield* fs.lstat(path).pipe(notFound);

  if (info?.type === "File" && new TextDecoder("utf-8", { ignoreBOM: true }).decode(yield* fs.readFile(path)) === text) {
    return [];
  }
  yield* atomicWrite(path, text, 0o644);

  return [`wrote ${toolsLocationPath}`];
}, Effect.catchTag("PlatformError", (error) => Effect.fail(new OfficeError({ message: error.message }))));
