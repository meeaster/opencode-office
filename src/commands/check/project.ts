import { isDeepStrictEqual } from "node:util";
import { Effect } from "effect";

import { readSynced } from "../../../sdk/inspection.ts";
import { desiredObservation } from "../../desired.ts";
import type { DesiredProject } from "../../desired.ts";
import { selectsPackage } from "../../office.ts";
import { OfficeError } from "../../office-error.ts";
import { matchesPolicy, requireRuntimePins, requireSharedPolicy } from "../../runtime-policy.ts";
import { pinnedTools } from "../../schema.ts";
import { authoringPaths, fingerprint } from "../../typed-publication/inputs.ts";
import { bindingSource, matchesBinding, readCompleted } from "../../typed-publication/record.ts";
import { deliveredPackages } from "../compose.ts";

const stale = (what: string) => new OfficeError({ message: `${what}; run office sync` });

/** Compare live declarations, source and delivery bytes before probing the configured runtime. */
export const checkApplication = Effect.fn("check.application")(function* (project: DesiredProject) {
  const { office, installation, gather, selection, origins, fingerprintBefore } = project;
  const pins = selectsPackage(office, "tools") ? yield* requireRuntimePins(office) : undefined;
  const record = yield* readCompleted(installation);
  if (pins && !pinnedTools.every(tool => matchesPolicy(record.office, tool, pins[tool]))) {
    return yield* stale("Runtime policies changed since sync");
  }
  yield* requireSharedPolicy(office, record, gather.packages);
  if (record.fingerprint !== fingerprintBefore || (yield* fingerprint(office.dir)) !== fingerprintBefore) {
    return yield* stale("Project inputs changed since sync");
  }
  const server = record.office.opencode;
  if (!isDeepStrictEqual(selection.identity, record.identity) || record.office.state !== office.state ||
      server?.url !== office.opencode?.url || server?.containerUrl !== office.opencode?.containerUrl ||
      server?.directory !== office.opencode?.directory || server?.listenHost !== office.opencode?.listenHost ||
      !isDeepStrictEqual(server?.envCommands, office.opencode?.envCommands) || record.packages.length !== selection.packages.length) {
    return yield* stale("Office identity, server or selection changed since sync");
  }

  const paths = yield* authoringPaths(office.dir);
  yield* Effect.forEach(record.packages, (item, index) => Effect.gen(function* () {
    const actual = selection.packages[index];
    const origin = origins[index];
    if (!matchesBinding(actual, item, gather.selected) || item.slot !== actual.slot ||
        item.collection !== origin.collection || item.module !== origin.module || item.commit !== origin.revision) {
      return yield* stale(`Package ${item.id} no longer matches its applied declaration`);
    }
    if ((yield* bindingSource(installation, item, paths)).digest !== item.digest) {
      return yield* stale(`Package ${item.id} sources changed since sync`);
    }
  }), { concurrency: 4, discard: true });

  const synced = yield* readSynced(office.dir);
  if (synced.phase !== "complete" || synced.fullSync === "failed") {
    return yield* stale("The last sync did not complete");
  }
  const current = yield* desiredObservation(project);
  if (synced.name !== office.name || synced.socketFirewall !== office.socketFirewall ||
      synced.minimumReleaseAge !== office.tools.minimumReleaseAge || synced.fingerprint !== current.fingerprint ||
      !isDeepStrictEqual(synced.packages, current.packages) || !isDeepStrictEqual(synced.jobs, current.jobs)) {
    return yield* stale("Published selection differs from the completed application");
  }
  return yield* deliveredPackages(record, gather);
}, Effect.mapError(error => new OfficeError({ message: error.message })));
