import { Effect, Exit, Scope } from "effect";

import { checkoutLease } from "../../src/checkout-lease.ts";
import { run } from "./effect.ts";

/** Takes the lease `name` in the office at `dir`, as another command would hold it, until disposed. */
export async function holdLease(dir: string, name: string) {
  const scope = await Effect.runPromise(Scope.make());
  const release = () => Effect.runPromise(Scope.close(scope, Exit.void));

  await run(checkoutLease(dir, name).pipe(Scope.provide(scope), Effect.onError(() => Scope.close(scope, Exit.void))));

  return { [Symbol.asyncDispose]: release };
}
