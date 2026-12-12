// Writes and reads the list of resolved.ts in package code, through the platform's FileSystem.
import { join } from "node:path";
import { Effect, FileSystem } from "effect";
import { PackageError } from "@office/core/sdk";
import { parseResolved, resolvedFolder, resolvedPath } from "./resolved.ts";
import type { Resolved } from "./resolved.ts";

/** Writes the list whole, by rename. */
export const writeResolved = Effect.fn("references.writeResolved")(function* (office: string, rows: ReadonlyArray<Resolved>) {
  const fs = yield* FileSystem.FileSystem;
  const path = join(office, resolvedPath);
  const text = `${JSON.stringify({ references: rows }, null, 2)}\n`;
  const current = yield* fs.lstat(path).pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)));
  if (current?.type === "File" && Buffer.from(text).equals(yield* fs.readFile(path))) {
    return;
  }

  const staging = `${path}.${process.pid}.tmp`;

  yield* fs.makeDirectory(join(office, resolvedFolder), { recursive: true });
  yield* fs.writeFileString(staging, text).pipe(
    Effect.andThen(fs.rename(staging, path)),
    Effect.ensuring(fs.remove(staging, { force: true }).pipe(Effect.ignore)),
  );
});

/** The list the last sync wrote; empty before the first. */
export const readResolved = Effect.fn("references.readResolved")(function* (office: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = join(office, resolvedPath);

  if (!(yield* fs.exists(path))) {
    return [];
  }

  return yield* Effect.fromResult(parseResolved(yield* fs.readFileString(path))).pipe(Effect.mapError(message => new PackageError({ message: `${message}; office sync writes it again` })));
});
