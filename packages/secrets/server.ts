// The managed OpenCode server's secrets: a flat SOPS file whose values `sops exec-env` gives the server.
import { Effect, Schema } from "effect";
import { PackageError } from "@office/core/sdk";
import { decrypt, parsed } from "./store.ts";
import type { Tools } from "./store.ts";

/** The names a server variable may not take: the office's reserved names, and those its environment commands set. */
export type ServerRules = { readonly allowed: (name: string) => boolean; readonly taken: ReadonlyArray<string> };

const Values = Schema.Record(Schema.String, Schema.String.check(Schema.isPattern(/^[^\0]*$/)));

/** Validates the server secrets `file` without returning any of its values. */
export const validateServerSecrets = Effect.fn("secrets.validateServerSecrets")(function* (dir: string, file: string, tools: Tools, { allowed, taken }: ServerRules) {
  const values = yield* parsed(Values.check(Schema.makeFilter(record => Object.keys(record).every(allowed))), yield* decrypt(dir, file, tools), file);

  if (Object.keys(values).some((key) => taken.includes(key))) {
    return yield* new PackageError({ message: `${file}: a variable is also defined by opencode.env_commands (contents withheld)` });
  }
});
