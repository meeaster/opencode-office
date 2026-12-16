import { Effect } from "effect";
import type { HostMachine } from "../../sdk/index.ts";

/** Machine facts for a function under test: no consent, no host environment and an empty unattended environment unless `facts` says otherwise. */
export function fakeMachine(facts: Partial<HostMachine> = {}): HostMachine {
  return {
    consented: false,
    environmentDigest: () => Effect.succeed(""),
    unattended: () => Effect.succeed({ path: [], environment: [] }),
    ...facts,
  };
}
