import { isDeepStrictEqual } from "node:util";
import { Console, Effect } from "effect";
import { Command } from "effect/cli";

import type { Office } from "../office.ts";
import { OfficeError } from "../office-error.ts";
import { commandOffice, OfficeFlag } from "./invocation.ts";
import { pinFor } from "../features/tools/releases.ts";
import type { Lock } from "../lock-schema.ts";
import { runtimeBinding, validArtifact } from "../runtime-policy.ts";
import { pinnedTools } from "../schema.ts";
import { defaultPins, editLock, lockFile } from "../versions.ts";

export const pin = Effect.fn("pin.write")(function* (office: Office) {
  return yield* editLock(office.dir, sections => Effect.gen(function* () {
    const lock: Lock = { ...defaultPins };
    const lines: Array<string> = [];

    for (const tool of pinnedTools) {
      const held = sections.runtime?.[tool];
      const tested = defaultPins[tool];
      const version = office.tools.runtimes[tool].version ?? held?.version ?? tested.version;
      const policy = runtimeBinding(office, tool);
      const artifact = version === tested.version ? tested
        : held?.version === version && held.policy && validArtifact(tool, held) ? held
        : yield* pinFor(tool, version);

      if (!validArtifact(tool, artifact)) {
        return yield* new OfficeError({ message: `${tool} ${version}: missing or invalid release digests` });
      }
      const next = { ...artifact, policy };

      lock[tool] = next;
      if (!isDeepStrictEqual(held, next)) {
        lines.push(held?.version === version && held.digest === next.digest
          ? `bound ${tool} ${version} to its policy`
          : `pinned ${tool} ${held?.version ?? "(none)"} → ${version} ${next.digest}`);
      }
    }
    sections.runtime = lock;

    return lines.length ? lines : [`${lockFile} already matches the runtime policies`];
  }));
});

export const pinCommand = Command.make("pin", {}, () => Effect.gen(function* () {
  const office = yield* commandOffice;

  for (const line of yield* pin(office)) {
    yield* Console.log(line);
  }
})).pipe(
  Command.withDescription("resolve the selected runtime policies and record their verified releases in office.lock"),
  Command.withGlobalFlags([OfficeFlag]),
);
