// `office pin`: rewrites office.lock for the versions office.yaml asks for. A version the lock
// already holds, or the tool's own default, needs no network; any other is looked up on GitHub or
// the registry, which also confirms it exists.
import { Console, Effect } from "effect";
import { Command } from "effect/cli";

import { httpClient } from "../lib/http.ts";
import { plain } from "../lib/plain.ts";
import type { Office } from "../office.ts";
import { commandOffice, inReader, OfficeFlag } from "./invocation.ts";
import { pinFor } from "../features/tools/releases.ts";
import { wantedVersion } from "../features/tools/runtime-pins.ts";
import type { Lock } from "../lock-schema.ts";
import { pinnedTools } from "../schema.ts";
import { defaultPins, lockFile, readLock, writeLock } from "../versions.ts";

export const pin = Effect.fn("pin.write")(function* (office: Office) {
  const before = yield* plain(() => readLock(office.dir));
  const lock: Lock = { ...defaultPins };
  const lines: string[] = [];

  for (const tool of pinnedTools) {
    const version = wantedVersion(office, tool);
    const held = before?.[tool];

    if (held?.version === version) lock[tool] = held;
    else if (defaultPins[tool].version === version) lock[tool] = defaultPins[tool];
    else lock[tool] = yield* pinFor(tool, version);

    if (held?.version !== lock[tool].version || held.digest !== lock[tool].digest) lines.push(`${tool} ${held?.version ?? "(none)"} → ${version} ${lock[tool].digest}`);
  }

  yield* plain(() => writeLock(office.dir, lock));

  return lines.length === 0 ? [`${lockFile} already matches office.yaml`] : lines.map((line) => `pinned ${line}`);
});

export const pinCommand = Command.make("pin", {}, () => inReader(Effect.gen(function* () {
  const office = yield* commandOffice;

  for (const line of yield* pin(office)) yield* Console.log(line);
}).pipe(Effect.provide(httpClient)))).pipe(
  Command.withDescription("write office.lock's runtime pins for the versions office.yaml pins"),
  Command.withGlobalFlags([OfficeFlag]),
);
