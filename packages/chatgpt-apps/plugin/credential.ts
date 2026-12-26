// The plugin and the bridge run where no Effect platform layer is installed (OpenCode supplies
// `effect` alone, and the bridge is a Bun bundle of it), so the office launcher runs through Node's
// child_process, inside a named Effect. The delivered plugin takes the configured launcher from its
// binding; the standalone bridge finds `office` on its service PATH.
import { execFile } from "node:child_process";
import { Effect, Redacted, Schema } from "effect";

// Bundlers inject this name lexically for a delivered plugin.
declare const __officeBinding: { readonly officeBin: string } | undefined;
const binding = typeof __officeBinding === "object" ? __officeBinding : undefined;

export class CredentialError extends Schema.TaggedError<CredentialError>()("CredentialError", { message: Schema.String }) {}

const HexKey = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));

export type KeyName = "CHATGPT_APPS_BRIDGE_KEY" | "CHATGPT_APPS_OPENCODE_KEY";

/** One of the package's keys, from `office secrets get` in `directory`'s office, never echoed. */
export const credential = Effect.fn("chatgptApps.credential")(function* (directory: string, name: KeyName) {
  const invalid = new CredentialError({ message: `Invalid ${name} in office package state.` });

  const key = yield* Effect.callback<string, CredentialError>(resume => {
    const child = execFile(binding ? binding.officeBin : "office", ["secrets", "get", "chatgpt-apps", name], { cwd: directory, encoding: "utf8" }, (error, stdout) =>
      resume(error === null ? Effect.succeed(stdout) : Effect.fail(new CredentialError({ message: error.message }))));

    child.stdin?.end();

    return Effect.sync(() => child.kill());
  });

  return Redacted.make(yield* Schema.decodeUnknownEffect(HexKey)(key).pipe(Effect.mapError(() => invalid)));
});
