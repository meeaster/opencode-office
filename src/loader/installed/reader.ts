import { join } from "node:path";
import { Effect, FileSystem, Result, Schema, Stdio, Stream } from "effect";
import { bindPaths } from "../../bound-paths.ts";
import { resultDescriptor } from "../../command-stdout.ts";
import { decode } from "../../parse.ts";
import { OfficeError } from "../../office.ts";
import type { Office } from "../../office.ts";
import { startReader, workerStatus } from "../worker.ts";
import { checkInstalled, hasPublishedSet, installedRoot } from "./paths.ts";

/**
 * Runs `args` in a reader bound to the published package set, and prints a package command's
 * result once the reader exits 0; undefined when the office has none.
 */
export const runReader = Effect.fn("installed.runReader")(function* (dir: string, args: ReadonlyArray<string>) {
  yield* checkInstalled(dir);

  if (!(yield* hasPublishedSet(dir))) {
    return;
  }

  const [status, bytes] = yield* Effect.scoped(Effect.gen(function* () {
    const child = yield* startReader(dir, args);

    // Read while the reader runs, so a long result never fills the pipe; a process the reader
    // started can hold the pipe open past the reader's exit.
    return yield* Effect.all([workerStatus(child), Stream.mkUint8Array(child.getOutputFd(resultDescriptor))], { concurrency: 2 });
  }));

  if (status === 0 && bytes.length) {
    yield* Stream.make(bytes).pipe(Stream.run((yield* Stdio.Stdio).stdout()));
  }

  return status;
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));

/** Binds this process to the installed or staged set, whose rejected copies don't load. */
export const bindReader = Effect.fn("installed.bindReader")(function* (dir: string, folder: string = installedRoot(dir)) {
  const fs = yield* FileSystem.FileSystem;
  const file = join(folder, "unavailable.json");
  const text = yield* fs.readFileString(file).pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("[]")));
  const read = decode(Schema.fromJsonString(Schema.Array(Schema.String)), text);

  if (Result.isFailure(read)) {
    return yield* new OfficeError({ message: `${file}: ${read.failure[0]}` });
  }
  const unavailable = new Set(read.success);

  yield* Effect.sync(() => bindPaths(dir, folder, unavailable, !Bun.isStandaloneExecutable && folder !== installedRoot(dir)));
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));

/** The selection a set is published with, as its selection.json holds it. */
export function selectionText(office: Pick<Office, "packages">) {
  return JSON.stringify(office.packages.map(({ name, settings, source }) => ({ name, settings, ...source })));
}
