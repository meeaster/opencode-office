import { Effect, Result, Schema } from "effect";

import { appliedDifference, staleApplied } from "../../applied-settings.ts";
import { serviceStatus, sharedNamespaces } from "../../features/compose/package-services.ts";
import { packageComposeFile } from "../../features/compose/services.ts";
import { fragmentNotes, orphanFragments, strayFragments } from "../../features/mise-integration/delivery.ts";
import { destinationProblems } from "../../features/mise-integration/projection.ts";
import type { Gathered } from "../../gather.ts";
import { unignoredFolders } from "../../layout.ts";
import { hostMachine, officeInfo, packageHost } from "../../lifecycle-inputs.ts";
import { pulledFolders } from "../../loader/sources/selection.ts";
import { machineData } from "../../office.ts";
import type { Office } from "../../office.ts";
import { decode } from "../../parse.ts";
import { anyFailure, messageOf } from "./context.ts";
import type { Context, Report } from "./context.ts";
import type { servicesRunning } from "./services.ts";

export const drift = Effect.fn("check.drift")(function* (office: Office, { gathered: { selected }, applied: appliedSettings }: Context) {
  const problems: Array<string> = [];
  problems.push(...yield* unignoredFolders(office.dir, selected));

  for (const folder of yield* pulledFolders(office)) {
    if (!selected.has(folder)) {
      problems.push(`.office/packages/${folder}/ is not in the current selection (office sync removes it)`);
    }
  }

  const listed = [...selected];

  problems.push(...yield* orphanFragments(office, listed), ...yield* strayFragments(office), ...staleApplied(appliedSettings, selected));

  return problems;
});

export const packageChecks = Effect.fn("check.packageChecks")(function* (office: Office, report: Report, { desired, gathered, applied }: Context, running: ReturnType<typeof servicesRunning>) {
  const shared = sharedNamespaces(gathered.packages);
  const runningServices = anyFailure(running).pipe(Effect.orElseSucceed((): Array<string> => []));

  for (const [index, item] of gathered.packages.entries()) {
    const { entry } = item;
    const difference = appliedDifference(applied, item);
    const notes = [desired.origins[index].collection, "delivery verified",
      difference === undefined ? "settings valid and applied" : `settings valid, but ${difference}`];
    let ok = difference === undefined;

    const services = yield* serviceStatus(office, item);
    const sharing = shared.get(entry.name);

    if (sharing !== undefined) {
      ok = false;
      notes.push(`its namespace ${item.manifest.namespace} is also package ${sharing.join(" and ")}'s, so office up refuses both; give one another namespace in its package definition`);
    }

    if (services.services.length > 0 || services.problems.length > 0) {
      const running = (yield* runningServices).filter((service) => services.services.includes(service));
      const state = running.length > 0 ? ` (running: ${running.join(", ")})` : (yield* runningServices).length > 0 && services.problems.length === 0 ? " (not running; office up starts them)" : "";

      notes.push(`${packageComposeFile} contributes services ${services.services.join(", ") || "none"}${item.manifest.namespace === entry.name ? "" : ` in namespace ${item.manifest.namespace}`}${state}`);
    }

    if (services.problems.length > 0) {
      ok = false;
      notes.push(`${packageComposeFile} problems, so office up won't apply it: ${services.problems.join("; ")}`);
    }

    if (services.pending) {
      notes.push(`its ${packageComposeFile} changed since office up applied it; office up --upgrade applies it`);
    }

    // A version the office changed is its own pin, not drift: only a missing tool, or one below
    // what the package needs, is.
    const tools = yield* fragmentNotes(office, item);
    notes.push(...tools.notes);
    if (!tools.ok) {
      ok = false;
    }

    yield* report(ok, `package ${entry.name}`, notes.join("; "));
  }

  for (const error of yield* destinationProblems(office, gathered.packages)) {
    yield* report(false, "machine destinations", error);
  }

  yield* packageCheckFunctions(office, report, gathered);
});

/** What a `check` function may return: one result per line. */
const ProblemList = Schema.Array(Schema.Struct({ level: Schema.Literals(["passed", "warning", "failed"]), message: Schema.String }));

/**
 * Each package's own `check` function, in the order packages loaded, from a complete gathering: one
 * line per result, or a failed line naming a package whose check fails or returns invalid results.
 */
const packageCheckFunctions = Effect.fnUntraced(function* (office: Office, report: Report, gathered: Pick<Gathered, "packages" | "entries">) {
  for (const item of gathered.packages) {
    const name = `package ${item.entry.name}`;
    const check = item.manifest.check;

    if (!check) {
      continue;
    }

    const result = yield* Effect.result(anyFailure(Effect.gen(function* () {
      const inputs = {
        office: officeInfo(office),
        machineData: machineData(office, item.entry.name),
        entries: gathered.entries,
        settings: structuredClone(item.settings),
        host: yield* packageHost(office, item.entry.name, { readOnly: true }),
        machine: yield* hostMachine(office),
      };

      return yield* check(inputs);
    })));

    if (Result.isFailure(result)) {
      yield* report(false, name, `its check failed: ${messageOf(result.failure)}`);

      continue;
    }

    const listed = decode(ProblemList, result.success);

    if (Result.isFailure(listed)) {
      yield* report(false, name, "its check returned something other than a list of problems");

      continue;
    }

    for (const { level, message } of listed.success) {
      yield* report(level === "warning" ? "warn" : level === "passed", name, message);
    }
  }
});
