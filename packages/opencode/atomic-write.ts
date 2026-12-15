import { basename, dirname, join } from "node:path";
import { Effect, FileSystem } from "effect";
import { SecureRandom } from "effect/crypto";
import { Hex } from "effect/encoding";
import { PackageError } from "@office/core/sdk";

const suffix = SecureRandom.SecureRandom.use(random => random.randomBytes(8)).pipe(Effect.map(Hex.encode), Effect.provide(SecureRandom.layerWebCrypto));

/**
 * Replaces `path` whole by rename. The temporary is written beside it, or in `staging`, a folder on
 * the same filesystem, when a leftover beside it would be in the way (as in a committed folder). A
 * failure is the platform's message.
 */
export const atomicWrite = Effect.fn("atomicWrite")(function* (path: string, content: string | Uint8Array, mode: number = 0o600, staging: string = dirname(path)) {
  const fs = yield* FileSystem.FileSystem;

  yield* fs.makeDirectory(dirname(path), { recursive: true });
  yield* fs.makeDirectory(staging, { recursive: true });
  const temporary = join(staging, `${basename(path)}.${yield* suffix}.new`);
  const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;

  yield* fs.writeFile(temporary, bytes, { mode, flag: "wx" }).pipe(
    Effect.andThen(fs.rename(temporary, path)),
    Effect.ensuring(fs.remove(temporary, { force: true }).pipe(Effect.ignore)),
  );
}, Effect.catchTag("PlatformError", error => Effect.fail(new PackageError({ message: error.message }))));
