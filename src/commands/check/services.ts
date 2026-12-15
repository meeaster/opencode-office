import { Effect, Result } from "effect";

import { listSpawned, planSweep, sweepIsEmpty } from "../../features/compose/package-spawns.ts";
import { appliedServices, appliedSpawns, parseCompose } from "../../features/compose/services.ts";
import type { Office } from "../../office.ts";
import { compose } from "../compose.ts";
import { anyFailure } from "./context.ts";
import type { Report } from "./context.ts";

export const serviceStates = Effect.fn("check.serviceStates")(function* (office: Office) {
  const rows = yield* compose(office, ["ps", "--all", "--format", "{{.Service}}\t{{.State}}\t{{.ExitCode}}\t{{.Image}}"], { capture: true });
  return rows.split("\n").filter(Boolean).map(row => {
    const [name, state, exit, image] = row.split("\t");
    return { name, state, exit, image };
  });
});

export function servicesRunning(states: ReturnType<typeof serviceStates>) {
  return Effect.map(states, rows => rows.filter(row => row.state === "running").map(row => row.name));
}

/**
 * One warning per package whose services are stopped while containers or networks carrying its
 * spawns label remain, which office down removes. Its volumes are expected to stay.
 */
export const spawnChecks = Effect.fn("check.spawnChecks")(function* (office: Office, report: Report, runningServices: ReturnType<typeof servicesRunning>) {
  const labels = yield* appliedSpawns(office);

  if (labels.size === 0) {
    return;
  }

  const running = yield* anyFailure(runningServices).pipe(Effect.orElseSucceed((): Array<string> => []));
  const applied = yield* appliedServices(office);

  for (const [name, label] of labels) {
    const read = parseCompose(applied.get(name) ?? "");

    if (Result.isSuccess(read) && Object.keys(read.success.services).some((service) => running.includes(service))) {
      continue;
    }

    const { found, errors } = yield* listSpawned([label]);
    const sweep = planSweep([label], found);
    const left = [...(sweep.containers.length > 0 ? [`containers ${sweep.containers.join(", ")}`] : []), ...(sweep.networks.length > 0 ? [`networks ${sweep.networks.join(", ")}`] : [])];

    if (errors.length > 0) {
      yield* report("warn", `package ${name}: spawned resources`, errors.join("; "));
    } else if (!sweepIsEmpty(sweep)) {
      yield* report("warn", `package ${name}: spawned resources`, `its services are stopped, but ${left.join(" and ")} labelled ${label} remain; office down removes them`);
    }
  }
});
