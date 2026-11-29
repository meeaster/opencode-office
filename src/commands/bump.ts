// `office bump`: selects the desired release of each mise tool the packages require
// (src/features/tools/selection.ts) and records it in office.lock. It installs nothing and changes no
// active mise file; it runs the office's pinned mise only behind the office's Socket Firewall.
import { attestation, firewalledMise, spawnRun, type ToolsRun } from "../features/tools/host.ts";
import { selectTools, type Run } from "../features/tools/selection.ts";
import { gatherPackages, problemLines } from "../gather.ts";
import { type Office, OfficeError } from "../office.ts";
import { Console, Effect } from "effect";
import { Command } from "effect/cli";
import { plain, plainPromise } from "../lib/plain.ts";
import { commandOffice, exitStatus, inReader, OfficeFlag } from "./invocation.ts";

/** The office's pinned mise behind its Socket Firewall; fails, asking mise nothing, when that can't run. */
const protectedMise = Effect.fnUntraced(function* (office: Office) {
  const firewalled = yield* plain(() => firewalledMise(office));

  if (!firewalled.ok) return yield* new OfficeError({ message: `office bump asked mise nothing: ${firewalled.reason}` });

  return firewalled.tools satisfies ToolsRun;
});

/** Runs the selection for the office's packages, with `mise` as the whole mise command when given; returns its lines, and whether office.lock was written. */
export const bump = Effect.fn("bump.select")(function* (office: Office, { mise, run = spawnRun() }: { mise?: readonly string[]; run?: Run } = {}) {
  const gathered = yield* plainPromise(() => gatherPackages(office, { machine: true }));

  if (!gathered.complete) return yield* new OfficeError({ message: `packages didn't load, so no release was selected: ${problemLines(gathered.problems).join("; ") || `not loaded: ${[...gathered.unread].join(", ")}`}; fix them and run office sync, then office bump` });

  if (mise !== undefined) {
    const selection = yield* plain(() => selectTools(office, gathered.packages, { mise, run, env: process.env }));

    return { ok: selection.ok, lines: selection.lines };
  }

  const tools = yield* protectedMise(office);
  const selection = yield* plain(() => selectTools(office, gathered.packages, { ...tools.inputs, run, env: process.env }));

  return { ok: selection.ok, lines: [attestation(tools), ...selection.lines] };
});

export const bumpCommand = Command.make("bump", {}, () => inReader(Effect.gen(function* () {
  const office = yield* commandOffice;
  const result = yield* bump(office);

  for (const line of result.lines) yield* Console.log(line);

  if (!result.ok) yield* exitStatus(1);
}))).pipe(
  Command.withDescription("select a release of each mise tool the packages require, at least minimum_release_age old (or a package entry's own), and record it in office.lock; installs nothing. machine.toml's exact pins are held"),
  Command.withShortDescription("select a release of each mise tool the packages require and record it in office.lock; installs nothing"),
  Command.withGlobalFlags([OfficeFlag]),
);
