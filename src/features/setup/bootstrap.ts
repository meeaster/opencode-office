import { join } from "node:path";
import { Effect, FileSystem } from "effect";

import { executorEnvFile, OfficeError, readEnvFile } from "../../office.ts";
import type { Office } from "../../office.ts";
import { runtimeOffice } from "../../runtime-policy.ts";
import type { Ask } from "../../report/index.ts";

export const defaultOwner = "secrets/executor-owner.enc.json";

/** Explicit paths remain authoritative, even if missing or unreadable. */
export const ownerStore = Effect.fn("setup.ownerStore")(function* (office: Office) {
  const configured = office.secrets?.executor_owner;
  if (configured !== undefined) {
    return configured;
  }
  const fs = yield* FileSystem.FileSystem;
  return (yield* fs.exists(join(office.dir, defaultOwner))) ? defaultOwner : undefined;
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));

/** An implicit store is for first bootstrap, never a new requirement on a token-only installation. */
export const bootstrapOffice = Effect.fn("setup.bootstrapOffice")(function* (source: Office, ask: Ask | undefined, consent: boolean) {
  const office = yield* runtimeOffice(source);

  if (office.secrets?.executor_owner !== undefined || (yield* readEnvFile(executorEnvFile(office))).EXECUTOR_TOKEN) {
    return office;
  }

  if (!consent && !(yield* ownerStore(office))) {
    const answer = ask && (yield* ask(`Save the Executor owner's login encrypted with SOPS at ${defaultOwner}? [yes/no]`));
    if (answer !== "yes") {
      return yield* new OfficeError({ message: `Executor bootstrap needs an encrypted owner store. Rerun office setup interactively or supply --owner-email <email> to use ${defaultOwner}. To choose another path, configure Secrets({ executor_owner: "secrets/owner.enc.json" }) in office.ts` });
    }
  }

  return { ...office, secrets: { ...office.secrets, executor_owner: defaultOwner } };
});

export function commitIdentity(office: Office) {
  return office.git?.name === undefined
    ? 'No commit identity in office.ts. Jobs use Git defaults or the cron identity. To choose one, set git: { name: "Your Name", email: "you@example.com" } in Office.define.'
    : `${office.git.name} <${office.git.email}> (office.ts)`;
}
