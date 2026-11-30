import { closeSync, constants, openSync } from "node:fs";
import { join } from "node:path";

import { Effect, FileSystem } from "effect";

import { tryFileLock } from "./lib/file-lock.ts";
import { OfficeError } from "./office.ts";

/** The lease package publication and office.lock writers hold. */
export const publicationLease = ".managed-generations";

/** A held lease: `fd` is its lock file's descriptor, which a child process that inherits it holds too. */
export type CheckoutLease = { readonly fd: number };

/**
 * Takes the lease `name` in the office at `dir` until the scope closes, or fails with `busy` while
 * another process holds it. The lock file is never reached through a link.
 */
export const checkoutLease = Effect.fn("checkoutLease")(function* (dir: string, name: string, busy = `reference ${name}: checkout lease unavailable; retry after the active Git checkout finishes`) {
  const fs = yield* FileSystem.FileSystem;
  const folder = join(dir, ".office/resolved/checkout-leases");

  yield* fs.makeDirectory(folder, { recursive: true });

  // FileSystem.open has no O_NOFOLLOW.
  const fd = yield* Effect.acquireRelease(
    Effect.try({
      try: () => openSync(join(folder, `${encodeURIComponent(name)}.lock`), constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600),
      catch: error => new OfficeError({ message: error instanceof Error ? error.message : String(error) }),
    }),
    fd => Effect.sync(() => closeSync(fd)),
  );

  if (!(yield* tryFileLock(fd, false))) return yield* new OfficeError({ message: `${busy} (the filesystem must support flock)` });

  return { fd } satisfies CheckoutLease;
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));
