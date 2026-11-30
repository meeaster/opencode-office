// `office secrets get` and `office secrets decrypt`: a secret on standard output, exactly as stored,
// for a pipe or a service; for the owner's terminal, not an agent transcript.
import { homedir } from "node:os";
import { resolve } from "node:path";
import { Config, Effect, Option, Redacted } from "effect";
import { type Command, PackageError } from "@office/sdk";
import { resolveTool } from "@office/tools/applied";
import { floors } from "@office/office/floors";
import { generatedValue } from "./generated.ts";
import { secrets } from "./handles.ts";
import { decrypt, identityFile, requireHostIdentity } from "./store.ts";

const variable = (name: string) => Config.option(Config.String(name)).pipe(Effect.orDie, Effect.map(Option.getOrUndefined));

/** Refuses any other number of words. */
const usage = (args: readonly string[], words: number, line: string) => args.length === words ? Effect.void : Effect.fail(new PackageError({ message: `usage: office ${line}` }));

/** The office's applied SOPS, which office up activates from the office package's requirement. */
const sopsOf = Effect.fnUntraced(function* (dir: string) {
  const sops = yield* resolveTool(dir, { name: "sops", minimum: floors.sops, bin: "sops" }).pipe(Effect.mapError(error => new PackageError({ message: error.message })));

  if (sops.status === "ready") return sops.path;

  if (sops.status === "drifted") return yield* new PackageError({ message: sops.message });

  return yield* new PackageError({ message: "sops isn't applied in this office yet: office setup --install-deps installs the office package's version, and office up applies it" });
});

export const get: Command = {
  summary: "Write one declared, generated package secret to standard output",
  usage: "<package> <key>",
  result: ({ args, entries, machineData }) => Effect.gen(function* () {
    yield* usage(args, 2, "secrets get <package> <key>");
    const [owner, key] = args;
    const declared = entries(secrets).some(entry => entry.owner === owner && entry.value.name === key);

    return { exact: yield* generatedValue(machineData, owner, key, declared) };
  }),
};

export const decryptCommand: Command = {
  summary: "Decrypt an office-relative SOPS JSON/YAML file to standard output as JSON",
  usage: "<file>",
  result: ({ args, office, machineData }) => Effect.gen(function* () {
    yield* usage(args, 1, "secrets decrypt <file>");
    const sops = yield* sopsOf(office.dir);
    const home = (yield* variable("HOME")) ?? homedir();
    // The machine folder is <state>/data/secrets/: the identity is refused inside the state folder too.
    const place = { dir: office.dir, state: resolve(machineData, "../..") };
    const identity = yield* requireHostIdentity(place, identityFile({ explicit: yield* variable("SOPS_AGE_KEY_FILE"), xdgConfigHome: yield* variable("XDG_CONFIG_HOME"), home }));

    // SOPS ends its JSON with a newline, so the text is written as it is.
    return Redacted.value(yield* decrypt(office.dir, args[0], { sops, identity }));
  }),
};
