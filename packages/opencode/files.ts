import { Effect, FileSystem, PlatformError } from "effect";

import { PackageError } from "@office/core/sdk";

/** A file or process failure as the one line office prints, in the platform's own words. */
export function officeFailure<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, Exclude<E, PlatformError.PlatformError> | PackageError, R>;
export function officeFailure<A, R>(effect: Effect.Effect<A, unknown, R>): Effect.Effect<A, unknown, R> {
  return Effect.mapError(effect, (error) => PlatformError.isPlatformError(error) ? new PackageError({ message: error.message }) : error);
}

/** What is at `path`, without following a link; undefined when nothing is. */
export const typeAt = (path: string) => Effect.flatMap(FileSystem.FileSystem, (fs) => fs.lstat(path).pipe(
  Effect.map((info): FileSystem.File.Type | undefined => info.type),
  Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)),
));

/** Whether anything is at `path`, following links; false when it can't be told. */
export const exists = (path: string) => Effect.flatMap(FileSystem.FileSystem, (fs) => fs.exists(path).pipe(Effect.orElseSucceed(() => false)));

const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });

/** A file's text with every byte kept, a leading byte order mark included (`readFileString` drops it). */
export const readText = (path: string) => Effect.flatMap(FileSystem.FileSystem, (fs) => Effect.map(fs.readFile(path), (bytes) => utf8.decode(bytes)));
