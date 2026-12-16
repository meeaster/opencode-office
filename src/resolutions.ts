import { Effect } from "effect";
import type { ResolutionInputs } from "../sdk/index.ts";
import type { Gathered } from "./gather.ts";
import { hostMachine, officeInfo } from "./lifecycle-inputs.ts";
import { machineData, OfficeError } from "./office.ts";
import type { Office } from "./office.ts";

/** Only consuming phases need complete pins. Selection, plan and resolution must admit new policies. */
export const requireResolutions = Effect.fn("resolutions.requireResolutions")(function* (office: Office, gathered: Pick<Gathered, "packages" | "entries">, phase: ResolutionInputs["phase"], definitions?: ReadonlyMap<string, string>) {
  const preflights = gathered.packages.filter(item => item.manifest.requireResolved !== undefined);
  const machine = preflights.length ? yield* hostMachine(office) : undefined;

  for (const { entry: { name }, manifest, settings } of preflights) {
    if (manifest.requireResolved && machine) {
      yield* manifest.requireResolved({ office: officeInfo(office), machineData: machineData(office, name), settings: structuredClone(settings), entries: gathered.entries, phase, machine, compose: definitions?.get(name) }).pipe(
        Effect.mapError(error => new OfficeError({ message: `package ${name}: ${error.message}` })),
      );
    }
  }
});
