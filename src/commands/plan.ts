import { Console, Effect } from "effect";
import { Command } from "effect/cli";

import { desiredObservation } from "../desired.ts";
import { writeDesired } from "../inspection.ts";
import { hostRequirements } from "../typed-gather.ts";
import { commandProject, Invocation, OfficeFlag } from "./invocation.ts";

export const planCommand = Command.make("plan", {}, () => Effect.gen(function* () {
  const desired = yield* commandProject;
  const { office, installation } = desired;
  const { launcherRevision } = yield* Invocation;
  const observation = yield* desiredObservation(desired).pipe(
    Effect.tapError(() => writeDesired(office.dir, { ok: false, phase: "plan" })),
  );
  yield* writeDesired(office.dir, observation);
  yield* Console.log([
    `Office: ${office.name}`,
    `Launcher: ${launcherRevision ?? "unknown"}`,
    `Core: ${installation.coreRevision}`,
    "Selected packages:",
    ...observation.packages.map(({ id, slot, collection, commit, integrations }) => [
      `  ${id}`, slot, commit ? `${collection}@${commit.slice(0, 12)}` : `${collection} (workspace)`,
      integrations?.length ? `integrations: ${integrations.join(", ")}` : undefined,
    ].filter(Boolean).join(" · ")),
    "Host supplied by this distribution:",
    `  ${hostRequirements.join(", ")}`,
  ].join("\n"));
})).pipe(
  Command.withDescription("validate office.ts and record the desired selection without applying it"),
  Command.withGlobalFlags([OfficeFlag]),
);
