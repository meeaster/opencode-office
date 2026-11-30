// The secrets registry. In this release office fills it from each loaded package's `secrets` field,
// on the package's behalf; a package adds nothing to it itself.
import { Schema } from "effect";
import { Registry } from "@office/sdk";

/** A value `office up` generates once for its package: `bytes` random bytes as hex or base64, after an optional fixed prefix. */
const Generated = Schema.Struct({
  name: Schema.String.check(Schema.isPattern(/^[A-Z][A-Z0-9_]*$/)),
  generate: Schema.Literals(["hex", "base64"]),
  bytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(16), Schema.isLessThanOrEqualTo(1024)),
  prefix: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9._:/+=-]*$/))),
});

export type Generated = typeof Generated.Type;

export const secrets = Registry.define({ id: "secrets", schema: Generated, key: secret => secret.name, keyScope: "package" });
