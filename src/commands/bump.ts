import { isDeepStrictEqual } from "node:util";
import { Console, Effect } from "effect";
import { Command } from "effect/cli";
import type { DesiredProject } from "../desired.ts";
import { attestation, firewalledMise } from "../features/tools/host.ts";
import type { Program } from "../features/tools/mise/mise.ts";
import { outcomeLines, planTools } from "../features/tools/selection.ts";
import type { SelectionInputs } from "../features/tools/selection.ts";
import { OfficeError } from "../office.ts";
import type { Office } from "../office.ts";
import { matchesSharedPolicy, runtimeOffice, sharedBinding, toolInputs } from "../runtime-policy.ts";
import type { ToolInputs } from "../runtime-policy.ts";
import { editLock, lockFile, readLockSection } from "../versions.ts";
import { commandProject, exitStatus, OfficeFlag } from "./invocation.ts";

/** Interactive bump may bind new demands. A maintenance run may advance only compatible rows. */
export const selectBoundTools = Effect.fn("bump.selectBoundTools")(function* (office: Office, packages: ToolInputs, inputs: SelectionInputs, applied = false) {
  const policy = sharedBinding(office, packages);
  const before = yield* readLockSection(office.dir, "tools");
  const skipped = { lines: [`Skipped shared tools: ${lockFile} no longer matches the applied tool demands; finish office sync`], failures: [], moves: [] };

  if (applied && (!before.size || !matchesSharedPolicy(before, policy))) {
    return skipped;
  }

  const { edit, lines, failures } = yield* planTools(office, packages, inputs);

  if (!edit || failures.length) {
    return { lines, failures, moves: [] };
  }

  return yield* editLock(office.dir, sections => {
    if (!isDeepStrictEqual(sections.tools, before)) {
      return { lines: [`Skipped shared tools: ${lockFile} changed during selection; finish office sync`], failures: [], moves: [] };
    }

    const selected = edit(sections.tools);
    if (applied && (selected.size !== before.size || [...selected.keys()].some(name => !before.has(name)))) {
      return skipped;
    }
    const moves = [...selected].flatMap(([tool, { version }]) => {
      const from = before.get(tool)?.version;

      return version === from ? [] : [{ tool, from: from ?? "none", to: version }];
    });

    sections.tools = selected;
    return { lines, failures, moves };
  });
});

export const bump = Effect.fn("bump.select")(function* (project: DesiredProject, { mise }: { mise?: Program } = {}) {
  const packages = toolInputs(project.gather.packages);
  const resolved = yield* runtimeOffice(project.office);

  if (mise !== undefined) {
    const selection = yield* selectBoundTools(resolved, packages, { mise });

    return { ok: selection.failures.length === 0, lines: outcomeLines(selection) };
  }

  const tools = yield* firewalledMise(resolved).pipe(
    Effect.catchTag("FirewallMissing", ({ reason }) => Effect.fail(new OfficeError({ message: `office bump asked mise nothing: ${reason}` }))),
  );
  const selection = yield* selectBoundTools(resolved, packages, tools.inputs);

  return { ok: selection.failures.length === 0, lines: [attestation(tools), ...outcomeLines(selection)] };
});

export const bumpCommand = Command.make("bump", {}, () => Effect.gen(function* () {
  const result = yield* bump(yield* commandProject);

  for (const line of result.lines) {
    yield* Console.log(line);
  }

  if (!result.ok) {
    yield* exitStatus(1);
  }
})).pipe(
  Command.withDescription("select a release of each mise tool the packages require, meeting the project and package release ages, and record it in office.lock; installs nothing. machine.mise.toml's exact pins are held"),
  Command.withShortDescription("select a release of each mise tool the packages require and record it in office.lock; installs nothing"),
  Command.withGlobalFlags([OfficeFlag]),
);
