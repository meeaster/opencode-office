import { Effect, FileSystem, Predicate } from "effect";
import type { PlatformError } from "effect";

/** Whether a failed stat found nothing at the path: none there, or a folder on the way is a file. */
function nothingThere(error: PlatformError.PlatformError): boolean {
  const { reason } = error;

  if (Predicate.isTagged(reason, "NotFound")) {
    return true;
  }

  return Predicate.isTagged(reason, "BadResource") && reason.cause instanceof Error && "code" in reason.cause && reason.cause.code === "ENOTDIR";
}

/** What is at `path`, through a link with `follow`; undefined when nothing is. */
export const entryAt = Effect.fnUntraced(function* (path: string, follow = false) {
  const fs = yield* FileSystem.FileSystem;

  return yield* (follow ? fs.stat(path) : fs.lstat(path)).pipe(Effect.catchIf(nothingThere, () => Effect.succeed(undefined)));
});

/** Whether something is at `path`, followed through links; false for any failure, as Node's `existsSync`. */
export const exists = Effect.fnUntraced(function* (path: string) {
  return yield* (yield* FileSystem.FileSystem).stat(path).pipe(Effect.as(true), Effect.orElseSucceed(() => false));
});

/** Where `path` really is, or undefined when it can't be followed there. */
export const realPathOf = Effect.fnUntraced(function* (path: string) {
  return yield* (yield* FileSystem.FileSystem).realPath(path).pipe(Effect.orElseSucceed(() => undefined));
});

/** A link's target text, or undefined when nothing is there; `false` for an entry that isn't a link. */
export const linkAt = Effect.fnUntraced(function* (path: string) {
  const info = yield* entryAt(path);

  if (info === undefined) {
    return undefined;
  }

  return info.type === "SymbolicLink" ? yield* (yield* FileSystem.FileSystem).readLink(path) : false;
});
