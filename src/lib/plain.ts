// The migration's adapter (design D15): Effect code calls code that is still plain through these,
// so a thrown OfficeError is the typed failure and anything else thrown is a defect. Deleted when
// no caller is left.
import { Effect } from "effect";

import { OfficeError } from "../office.ts";

const officeFailure = Effect.catchDefect((defect: unknown) => defect instanceof OfficeError ? Effect.fail(defect) : Effect.die(defect));

/** `run()`, a plain synchronous function, as an Effect. */
export function plain<A>(run: () => A): Effect.Effect<A, OfficeError> {
  return Effect.sync(run).pipe(officeFailure);
}

/** `run()`, a plain async function, as an Effect. */
export function plainPromise<A>(run: () => Promise<A>): Effect.Effect<A, OfficeError> {
  return Effect.promise(() => run()).pipe(officeFailure);
}
