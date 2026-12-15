// The secrets registry: what each package declares. Office adds a definition's `secrets` field, the
// values office up generates, on the package's behalf; a package adds the secrets its owner provides
// with `secrets.add` in its setup.
import { posix } from "node:path";
import { Schema } from "effect";
import { Registry } from "@office/core/sdk";
import type { AddContext, Entries } from "@office/core/sdk";
import { Name, officeEnvironment } from "./environment.ts";

/** A value `office up` generates once for its package: `bytes` random bytes as hex or base64, after an optional fixed prefix. */
const Generated = Schema.Struct({
  name: Name,
  generate: Schema.Literals(["hex", "base64"]),
  bytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(16), Schema.isLessThanOrEqualTo(1024)),
  prefix: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9._:/+=-]*$/))),
});

export type Generated = typeof Generated.Type;

const isRegExp = (source: string) => {
  try {
    new RegExp(source);

    return true;
  } catch {
    return false;
  }
};

/**
 * A value the owner provides with `office secrets set`: what `set` shows them (`label`, and `guide`,
 * where to get it), and a `pattern` the value must match. With `env: true` it is an environment
 * secret: kept in the file office.ts's `secrets.server` names, and available to environment consumers; without it, kept in its owner's store and read on demand. With
 * `service: true`, `office up` also decrypts it to a file of its own for the package's compose file,
 * which names that file's path as `${<NAME>_FILE}`.
 */
export const Provided = Schema.Struct({
  name: Name,
  label: Schema.String.check(Schema.isMinLength(1)),
  guide: Schema.optionalKey(Schema.String),
  pattern: Schema.optionalKey(Schema.String.check(Schema.makeFilter(isRegExp, { message: "must be a regular expression" }))),
  env: Schema.optionalKey(Schema.Boolean),
  service: Schema.optionalKey(Schema.Boolean),
});

export type Provided = typeof Provided.Type;

export type Secret = Generated | Provided;

export function isGenerated(secret: Secret): secret is Generated {
  return "generate" in secret;
}

/** Whether `secret` is kept in the shared environment store. */
export function isEnvironment(secret: Secret): secret is Provided & { readonly env: true } {
  return !isGenerated(secret) && secret.env === true;
}

/** Whether `office up` delivers `secret` to its package's services as a file. */
export function isService(secret: Secret): secret is Provided & { readonly service: true } {
  return !isGenerated(secret) && secret.service === true;
}

/** The compose variable that holds the path of service secret `name`'s file. */
export function serviceVariable(name: string): string {
  return `${name}_FILE`;
}

// Provided first: a package's own addition is one, and a failure names the first member's fields;
// a definition's `secrets` field was checked before it gets here.
const registry = Registry.define({ id: "secrets", schema: Schema.Union([Provided, Generated]), key: secret => secret.name, keyScope: "package" });

type Environment = { file?: string; names: ReadonlyArray<string> };

export function environment(entries: Entries): Environment {
  const own = entries(officeEnvironment)[0]?.value;
  const names = entries(registry).flatMap(({ value }) => isEnvironment(value) ? [value.name] : []);
  return { file: own?.file, names: [...new Set([...names, ...(own?.names ?? [])])] };
}

export const secrets = {
  stores: Registry.define({
    id: "secrets.stores",
    schema: Schema.Struct({ path: Schema.NonEmptyString }),
    key: store => posix.normalize(store.path),
  }),
  ...registry,
  /**
   * Declares a secret the office's owner provides, named with the package's namespace in capitals,
   * such as DOOP_AGENT_KEY. Call it in `setup`, so it can depend on settings. A generated secret
   * comes only from the definition's `secrets` field.
   */
  add: (ctx: AddContext, secret: typeof Provided.Encoded) => ctx.add(registry, secret),
};
