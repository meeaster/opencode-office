import { Effect, FileSystem } from "effect";
import { OfficeError } from "../../office.ts";

/** What is at `path`, without following a link there; undefined when nothing is. Fails when it is not a real `type`. */
export const checkPath = Effect.fn("installed.checkPath")(function* (path: string, type: "folder" | "file") {
  const fs = yield* FileSystem.FileSystem;

  const entry = yield* fs.lstat(path).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)),
    Effect.mapError(error => new OfficeError({ message: error.message })),
  );

  if (entry && entry.type !== (type === "folder" ? "Directory" : "File")) {
    return yield* new OfficeError({ message: `cannot use ${path}: expected a real ${type}; move it aside and run office sync --packages` });
  }

  return entry;
});
