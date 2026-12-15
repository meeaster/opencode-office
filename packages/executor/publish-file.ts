import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { Effect, FileSystem } from "effect";

export const publishFile = Effect.fn("executor.publishFile")(function* (path: string, text: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.new`;
  yield* fs.writeFileString(temporary, text, { mode: 0o600, flag: "wx" }).pipe(
    Effect.andThen(fs.rename(temporary, path)),
    Effect.ensuring(fs.remove(temporary, { force: true }).pipe(Effect.ignore)),
  );
});
