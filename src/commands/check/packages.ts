import { Effect, FileSystem, Result, Schema } from "effect";
import { join, relative } from "node:path";

import { appliedDifference, staleApplied } from "../../applied-settings.ts";
import { serviceStatus, sharedNamespaces } from "../../features/compose/package-services.ts";
import { packageComposeFile } from "../../features/compose/services.ts";
import { executorAccess } from "../../features/executor/executor.ts";
import { fragmentNotes, orphanFragments, strayFragments } from "../../features/mise-integration/delivery.ts";
import { destinationProblems } from "../../features/mise-integration/projection.ts";
import { cloneTarget, pluginClones } from "../../features/opencode/delivery.ts";
import { bundleChecks } from "../../features/opencode/inspect.ts";
import { configFile, installedPanelNames, locate, panelDir, panelId, panelState, readPanelRecord, removalNote } from "../../features/opencode/desktop.ts";
import { cloneFolder, entries as pluginEntries, entry as entryAt, pluginFolder, readCopies } from "../../features/opencode/ownership.ts";
import type { Gathered } from "../../gather.ts";
import { clones, unignoredFolders } from "../../layout.ts";
import { officeInfo, packageHost } from "../../lifecycle-inputs.ts";
import { pulledFolders } from "../../loader/sources/selection.ts";
import { machineData, OfficeError } from "../../office.ts";
import type { Office } from "../../office.ts";
import { decode } from "../../parse.ts";
import { anyFailure, messageOf } from "./context.ts";
import type { Context, Report } from "./context.ts";
import type { servicesRunning } from "./services.ts";

const exists = (path: string) => Effect.gen(function* () {
  return yield* (yield* FileSystem.FileSystem).exists(path);
}).pipe(Effect.orElseSucceed(() => false));

export const drift = Effect.fn("check.drift")(function* (office: Office, { loaded, gathered: { selected }, applied: appliedSettings }: Context) {
  const problems: Array<string> = [];
  problems.push(...yield* unignoredFolders(office.dir));

  for (const clone of clones(office)) {
    if (!(yield* exists(join(clone.dir, ".git")))) {
      problems.push(`${clone.kind} ${relative(office.dir, clone.dir)} is not cloned`);
    }
  }

  const copies = yield* readCopies(office);
  const cloned = new Set(office.plugins.map(plugin => plugin.name));

  for (const name of copies) {
    if (!loaded.plugins.has(name)) {
      problems.push(`${pluginFolder}/${name} is a copy of no declared package plugin (office sync removes it)`);
    }
  }

  for (const { name, office: owned, target, copied } of yield* pluginEntries(office, copies)) {
    if (copied || !owned || target === undefined || loaded.plugins.has(name) || (cloned.has(name) && target === cloneTarget(name))) {
      continue;
    }
    problems.push(`${pluginFolder}/${name} links to ${target}, the plugin of no declared package or clone (office sync removes it)`);
  }

  for (const clone of pluginClones(office)) {
    const link = yield* entryAt(office, clone.name, copies);

    if ((yield* exists(join(clone.dir, ".git"))) && !(link?.office && !link.copied && link.target === cloneTarget(clone.name))) {
      problems.push(`plugin ${clone.name} is cloned but ${pluginFolder}/${clone.name} doesn't link to it${link && !link.office ? " (an entry of the office's own is there)" : " (office sync links it)"}`);
    }
  }

  for (const folder of yield* pulledFolders(office)) {
    if (!selected.has(folder)) {
      problems.push(`.office/packages/${folder}/ is not in the current selection`);
    }
  }

  const listed = [...selected];

  problems.push(...yield* orphanFragments(office, listed), ...yield* strayFragments(office), ...staleApplied(appliedSettings, selected));

  return problems;
});

/**
 * Clones in `.office/plugins/` that no `plugins:` entry declares, such as a withdrawn one. Sync
 * never deletes them, since a checkout may hold local work, so check says where they are.
 */
export const withdrawnClones = Effect.fn("check.withdrawnClones")(function* (office: Office, report: Report) {
  const folder = join(office.dir, cloneFolder);

  if (!(yield* exists(folder))) {
    return;
  }
  const declared = new Set(office.plugins.map((plugin) => plugin.name));
  const names = yield* (yield* FileSystem.FileSystem).readDirectory(folder).pipe(Effect.mapError(error => new OfficeError({ message: error.message })));

  for (const name of names.filter((item) => !item.startsWith(".") && !declared.has(item)).sort()) {
    yield* report("warn", `plugin clone ${name}`, `${cloneFolder}/${name} is a checkout no plugins: entry declares, so nothing loads it; office sync keeps it, as it may hold local work. If you don't want it, remove ${cloneFolder}/${name}`);
  }
});

export const packageChecks = Effect.fn("check.packageChecks")(function* (office: Office, report: Report, { desired, gathered, loaded, applied }: Context, running: ReturnType<typeof servicesRunning>) {
  const shared = sharedNamespaces(gathered.packages);
  const verify = yield* bundleChecks(office, yield* readCopies(office));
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

    if (loaded.plugins.has(entry.name)) {
      const problem = yield* verify(entry.name);
      notes.push(problem ?? `plugin bundled to ${pluginFolder}/${entry.name} (office-wide discovery)`);
      if (problem) {
        ok = false;
      }
    }

    yield* report(ok, `package ${entry.name}`, notes.join("; "));
  }

  for (const error of yield* destinationProblems(office, gathered.packages)) {
    yield* report(false, "machine destinations", error);
  }

  yield* packageCheckFunctions(office, report, gathered);
});

/** What a `check` function may return: a list of problems. */
const ProblemList = Schema.Array(Schema.Struct({ level: Schema.Literals(["warning", "failed"]), message: Schema.String }));

/**
 * Each package's own `check` function, in the order packages loaded, from a complete gathering: a
 * warning line for each warning, a failed line for each failure, and a failed line naming the
 * package for one that fails or returns something other than problems.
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
        executor: yield* executorAccess(office, { readOnly: true }),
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
      yield* report(level === "warning" ? "warn" : false, name, message);
    }
  }
});

/**
 * One line per package panel: installed on the desktop app's machine, registered in its config, and
 * the office's copy, naming the office that installed another (the install is per machine, so the
 * last sync wins). Also one line for each panel this office installed whose package it no longer lists.
 */
export const panelChecks = Effect.fn("check.panelChecks")(function* (office: Office, report: Report, { loaded: plan }: Context) {
  const panels = [...plan.panels].map(([name, bundle]) => ({ name, bundle }));
  const where = yield* locate();

  if (where.kind === "unreachable") {
    for (const panel of panels) {
      yield* report("warn", `panel ${panelId(panel.name)}`, `not checked: ${where.reason}`);
    }

    return;
  }

  const { machine } = where;
  const config = yield* configFile(machine);

  for (const panel of panels) {
    const state = yield* panelState(machine, panel);
    const notes: Array<string> = [];
    let ok: boolean | "warn" = true;

    if (state.record === undefined && !state.current) {
      ok = false;
      notes.push(`not installed on ${machine.label} (office sync installs it in ${panelDir(machine, panel.name)})`);
    } else if (state.current) {
      notes.push(`installed on ${machine.label} in ${panelDir(machine, panel.name)}, matching this office's bundle${state.record !== undefined && state.record.dir !== office.dir ? ` (last synced by office ${state.record.office})` : ""}`);
    } else {
      ok = "warn";
      notes.push(
        state.record !== undefined && state.record.dir !== office.dir
          ? `${machine.label} has another bundle, installed by office ${state.record.office} (${state.record.dir}); the last sync wins, so office sync here installs this office's`
          : `${machine.label} has another bundle than this office's; office sync installs this office's`,
      );
    }

    if (state.registered === undefined) {
      ok = false;
      notes.push(`${config} can't be read`);
    } else if (state.registered) {
      notes.push(`registered in ${config}`);
    } else {
      ok = false;
      notes.push(`not in plugins in ${config} (office sync adds ${machine.url(panel.name)})`);
    }

    yield* report(ok, `panel ${panelId(panel.name)}`, notes.join("; "));
  }

  for (const name of yield* installedPanelNames(machine)) {
    const record = yield* readPanelRecord(machine, name);

    if (panels.some((panel) => panel.name === name) || record?.dir !== office.dir || record.office !== office.name) {
      continue;
    }

    const note = yield* removalNote(machine, name);

    yield* report("warn", `panel ${panelId(name)}`, `this office installed it, but none of its packages has that panel now. ${note}`);
  }
});
