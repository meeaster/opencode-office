import { Effect } from "effect";
import { checkoutLease, publicationLease } from "../../checkout-lease.ts";
import { publicationBusy } from "../../versions.ts";
import { applicationLease } from "./lease.ts";

export { applyHooks, prepareHooks, checkMachine, fullSyncHooks, installPanels } from "./application.ts";

export const leaseProjectPublication = Effect.fn("publication.leaseProjectPublication")(function* (dir: string) {
  yield* applicationLease(dir);
  yield* checkoutLease(dir, publicationLease, publicationBusy);
});
