import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Effect, Redacted, Schema } from "effect";
import { PackageError } from "@office/core/sdk";
import { atomicWrite, encrypt, parsed, runTool } from "./store.ts";
import type { Tools } from "./store.ts";

export { toolsOf } from "./commands.ts";
export { decrypt, parsed, source } from "./store.ts";

/** Publish the encrypted file only after this host has recovered the original JSON. */
export const encryptVerified = Effect.fn("secrets.encryptVerified")(function* (dir: string, file: string, plaintext: Redacted.Redacted<string>, tools: Tools) {
  const encrypted = yield* encrypt(dir, file, plaintext, tools.sops);
  const probe = yield* runTool(tools.sops, ["decrypt", "--input-type", /\.ya?ml$/.test(file) ? "yaml" : "json", "--output-type", "json"], {
    input: Redacted.make(encrypted), cwd: dir, env: { SOPS_AGE_KEY_FILE: tools.identity },
  });
  if (probe.status !== 0) {
    return yield* new PackageError({ message: `SOPS recovery is not ready for ${file}; enroll this host's public age recipient first` });
  }
  const recovered = yield* parsed(Schema.Json, Redacted.make(probe.stdout), file);
  if (!isDeepStrictEqual(recovered, yield* parsed(Schema.Json, plaintext, file))) {
    return yield* new PackageError({ message: `SOPS recovery verification failed for ${file}` });
  }
  yield* atomicWrite(join(dir, file), encrypted);
});
