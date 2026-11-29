import { Effect } from "effect";
import { checkoutLease } from "../../checkout-lease.ts";
import { OfficeError } from "../../office.ts";

const applicationLock = ".office/resolved/checkout-leases/.package-application.lock";

/**
 * The lease that preparing and applying packages hold, until the scope closes; failing to open or
 * take it names the package application lock.
 */
export const applicationLease = Effect.fn("publication.applicationLease")(function* (dir: string) {
  return yield* checkoutLease(dir, ".package-application", `another office sync or package update holds ${applicationLock}; retry once it finishes`).pipe(
    Effect.mapError(error => new OfficeError({ message: `cannot take the package application lock: ${error.message}` })),
  );
});
