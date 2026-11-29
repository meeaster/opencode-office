import { Effect } from "effect";
import { openCheckoutLease } from "../../checkout-lease.ts";
import { OfficeError } from "../../office.ts";

const applicationLock = ".office/resolved/checkout-leases/.package-application.lock";

function take(dir: string) {
  const lease = openCheckoutLease(dir, ".package-application");

  try {
    lease.acquire(`another office sync or package update holds ${applicationLock}; retry once it finishes`);

    return lease;
  } catch (error) {
    lease[Symbol.dispose]();

    throw error;
  }
}

/**
 * The lease that preparing and applying packages hold, until the scope closes; failing to open or
 * take it names the package application lock.
 */
export const applicationLease = Effect.fn("publication.applicationLease")(function* (dir: string) {
  return yield* Effect.acquireRelease(
    Effect.try({ try: () => take(dir), catch: error => new OfficeError(`cannot take the package application lock: ${error instanceof Error ? error.message : String(error)}`) }),
    lease => Effect.sync(() => lease[Symbol.dispose]()),
  );
});
