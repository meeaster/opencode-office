// What the office declares: each package's secrets in the registry, and the office's own entries,
// which the secrets package's settings hold and `office` owns.
import { posix } from "node:path";
import { Effect, Schema } from "effect";
import type { Entries } from "@office/core/sdk";
import { Provided, secrets } from "./handles.ts";
import type { Secret } from "./handles.ts";

const uniqueNames = Schema.makeFilter((entries: ReadonlyArray<Provided>) => {
  const names = entries.map(entry => entry.name);
  const twice = names.filter((name, at) => names.indexOf(name) !== at);

  return twice.length === 0 || `each name once: ${[...new Set(twice)].join(", ")} is given more than once`;
});

const Store = Schema.NonEmptyString.check(Schema.makeFilter(path => {
  const file = posix.normalize(path);

  return !posix.isAbsolute(file) && file !== ".." && !file.startsWith("../") && !file.startsWith("secrets/provided/");
}, { message: "must be a file in the office outside secrets/provided/" }));

export const Settings = Schema.Struct({
  server: Schema.optionalKey(Store),
  executor_owner: Schema.optionalKey(Store),
  entries: Schema.Array(Provided).check(uniqueNames).annotate({
    description: "Secrets the office itself keeps, each { name, label, guide?, pattern?, env? }: office secrets set office <name> stores one encrypted, in secrets/provided/office.enc.json, or with env: true in the file secrets.server names, which the managed OpenCode server gets as its environment",
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
}).check(Schema.makeFilter(({ server, executor_owner }) => server === undefined || posix.normalize(server) !== posix.normalize(executor_owner ?? "secrets/executor-owner.enc.json") || {
  path: ["server"], issue: "must be distinct from the Executor owner store",
}));

export type Settings = typeof Settings.Type;

/** Who keeps the office's own entries, as the commands name it. */
export const officeOwner = "office";

/** A declared secret and who declares it: a package's name, or `office`. */
export type Declared = { readonly owner: string; readonly secret: Secret };

/** Every declared secret: the packages', then the office's own entries. */
export function declaredSecrets(entries: Entries, settings: Settings): ReadonlyArray<Declared> {
  return [...entries(secrets).map(({ owner, value }) => ({ owner, secret: value })), ...settings.entries.map(secret => ({ owner: officeOwner, secret }))];
}
