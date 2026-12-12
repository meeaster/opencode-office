// The Executor owner login, kept encrypted in the office (office.ts's secrets.executor_owner).
import { Effect, Redacted, Schema } from "effect";
import { PackageError } from "@office/core/sdk";
import { atomicWrite, decrypt, encrypt, exists, parsed, source } from "./store.ts";
import type { Tools } from "./store.ts";

const Nonempty = Schema.Trim.check(Schema.isMinLength(1));

/** The owner record's fields; `email` matches `emailPattern`, the office's rule for email fields. */
function ownerSchema(emailPattern: RegExp) {
  return Schema.Struct({
    email: Nonempty.check(Schema.isPattern(emailPattern)),
    password: Schema.RedactedFromValue(Schema.String.check(Schema.isMinLength(1))),
    name: Nonempty,
    organization: Nonempty,
  });
}

export type Owner = ReturnType<typeof ownerSchema>["Type"];

/** Encrypts `owner` to `file` and proves local recovery before any owner account can be created. */
export const saveOwner = Effect.fn("secrets.saveOwner")(function* (dir: string, file: string, owner: Owner, tools: Tools, emailPattern: RegExp) {
  const encrypted = yield* encrypt(dir, file, Redacted.make(JSON.stringify({ ...owner, password: Redacted.value(owner.password) })), tools.sops);
  const target = yield* source(dir, file);

  yield* atomicWrite(target, encrypted);

  const recovered = yield* parsed(ownerSchema(emailPattern), yield* decrypt(dir, file, tools), file);

  if (Redacted.value(recovered.password) !== Redacted.value(owner.password)) {
    return yield* new PackageError({ message: "encrypted owner recovery verification failed" });
  }
});

/** The owner record `file`, decrypted with `tools`, which are read only when there is a file. */
export const ownerRecord = Effect.fn("secrets.ownerRecord")(function* <E, R>(dir: string, file: string | undefined, tools: Effect.Effect<Tools, E, R>, emailPattern: RegExp) {
  if (file === undefined) {
    return yield* new PackageError({ message: "no secrets.executor_owner source configured; run office setup" });
  }

  return yield* parsed(ownerSchema(emailPattern), yield* decrypt(dir, file, yield* tools), file);
});

/** Decrypts the owner record `file`, when configured, before any service changes, so a failure changes nothing. */
export const prepareSecrets = Effect.fn("secrets.prepareSecrets")(function* <E, R>(dir: string, file: string | undefined, tools: Effect.Effect<Tools, E, R>, emailPattern: RegExp, { allowMissingOwner = false }: { allowMissingOwner?: boolean } = {}) {
  if (file === undefined) {
    return;
  }

  if (!allowMissingOwner || (yield* exists(yield* source(dir, file)))) {
    yield* ownerRecord(dir, file, tools, emailPattern);
  }
});
