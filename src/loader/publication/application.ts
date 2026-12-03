import { join } from "node:path";
import { Effect, FileSystem, Schema, Stream } from "effect";
import { linkForEditors } from "../installed/links.ts";
import type { Gathered } from "../../gather.ts";
import { runPackageHooks } from "../../lifecycle-inputs.ts";
import { installPanel, locate, panelId, removalNote } from "../../features/opencode/desktop.ts";
import { syncMachine } from "../../features/machine/owned-files.ts";
import { machineReconciliation } from "../../features/machine/plan.ts";
import { deliverPlugins, withPluginPlan } from "../../features/opencode/delivery.ts";
import { readDeclarations } from "../../features/opencode/declarations.ts";
import type { Declaration } from "../../features/opencode/declarations.ts";
import { syncTools } from "../../features/mise-integration/delivery.ts";
import { OfficeError } from "../../office.ts";
import type { Office } from "../../office.ts";
import { removePackage } from "../sources/copies.ts";
import { prepareAppliedSettings, publishAppliedSettings } from "../../applied-settings.ts";
import { publishToolsLocation } from "../../features/tools/applied.ts";
import { failure, isFailure } from "../../lib/change.ts";
import type { Change } from "../../lib/change.ts";
import { appliedSettingsPath } from "../../../sdk/applied-settings.ts";
import { PackageError } from "../../../sdk/index.ts";
import { excludeAppliedSettings, excludedPath, excludePlumbing, updateExcluded } from "../../exclude-plumbing.ts";

/**
 * Applies a published package set from its gathering. While a selected package is unread (this
 * sync couldn't fetch it), what it claims is unknown, so the applied settings aren't published, no
 * package's sync function runs and no package's tools or machine files are reconciled; the
 * others' OpenCode plugins and panels are still delivered, and the unread package's stay as the
 * last sync left them. Succeeds with the paths the sync functions excluded from commits.
 */
export const applyPackages = Effect.fn("publication.applyPackages")(function* (office: Office, gathered: Gathered, changes: Array<Change>, exclude: boolean, withdrawals: string) {
  const fs = yield* FileSystem.FileSystem;
  const installed = gathered.inventory;

  // Before any plugin is linked, so a plugin can watch for settings even before they're published.
  yield* prepareAppliedSettings(office);

  // .office/packages/ holds only what sync pulled in, so a folder no package wants goes. Its panel
  // stays on the app's machine, where other offices may use it.
  const removedPanels: Array<string> = [];
  let declarations: Map<string, Declaration> | undefined;

  for (const name of yield* fs.readDirectory(withdrawals)) {
    if (installed.unread.has(name) || installed.selected.has(name)) {
      continue;
    }

    // The last synced registration names the bundle.
    const claim = (declarations ??= yield* readDeclarations(office)).get(name);
    const bundle = claim?.state === "declared" ? claim.paths.panel : undefined;

    if (bundle !== undefined && (yield* fs.exists(join(withdrawals, name, bundle)))) {
      removedPanels.push(name);
    }

    changes.push(...yield* removePackage(office, name, join(withdrawals, name)));
    yield* fs.remove(join(withdrawals, name), { recursive: true });
  }

  // The machine is reconciled, and packages' sync functions run, only once every selected package
  // loaded. A sync function that fails stops the rest, plugins and panels included.
  const paths = new Set<string>();

  if (gathered.unread.size) {
    const unknown = [...gathered.unread].join(", ");

    changes.push(`not publishing the applied settings: package ${unknown} is selected but unread, so they would be incomplete`, `not running any package's sync function: what package ${unknown} registers is unknown until a sync loads it`, `not reconciling any package's tools or machine files: what package ${unknown} claims is unknown until a sync loads it`);
  } else {
    // Before any hook or delivery, so each sees the settings it is applied with. A hook that
    // fails later leaves them published, and excluded from commits. Settings Git wouldn't
    // ignore aren't published: the application stops, any earlier snapshot left as it was.
    const exclusion = yield* excludeAppliedSettings(office);

    changes.push(...exclusion);

    if (exclusion.some(isFailure)) {
      return yield* new OfficeError({ message: `not publishing the applied settings: ${appliedSettingsPath} isn't kept out of commits (above)` });
    }
    // Each step's lines are recorded as it completes, so a later failure still reports them.
    for (const step of [publishAppliedSettings(office, installed.installed), publishToolsLocation(office)]) {
      changes.push(...yield* step);
    }

    const exclude = (additions: ReadonlyArray<string>) => Effect.forEach(additions, path => Effect.fromResult(excludedPath(path)).pipe(Effect.tap(checked => Effect.sync(() => paths.add(checked)))), { discard: true }).pipe(Effect.mapError(error => new PackageError({ message: error.message })));
    const hooks = runPackageHooks(office, gathered, { phase: "sync", exclude });

    // One package's sync function at a time, in load order; the first that fails stops the rest.
    yield* Stream.runForEach(hooks, result => result.ok ? Effect.sync(() => changes.push(...result.lines)) : Effect.fail(new SyncStopped({ message: result.problem, step: "hook" })));

    changes.push(...yield* syncTools(office, gathered.packages, [...gathered.selected]), ...yield* syncMachine(office, yield* machineReconciliation, gathered));
  }

  // Any failure while planning or delivering plugins stops the application there.
  const plan = yield* anyFailure(Effect.gen(function* () {
    const plan = yield* withPluginPlan(office, { ...installed, problems: [] }, gathered.assets);

    changes.push(...plan.problems.map((problem) => failure(`FAILED package ${problem.packages.join(", ")}: ${problem.message}`)));

    if (plan.conflict) {
      return yield* new OfficeError({ message: "a plugin destination belongs to the owner" });
    }
    changes.push(...yield* deliverPlugins(office, plan, path => updateExcluded(office, { add: [path] })));

    return plan;
  })).pipe(Effect.mapError(error => new SyncStopped({ message: error instanceof Error ? error.message : String(error), step: "plugins" })));

  for (const step of [installPanels(office, plan.panels, removedPanels), linkForEditors(office.dir)]) {
    changes.push(...yield* step);
  }

  const excluded = [...paths].sort();

  if (exclude && !gathered.unread.size) {
    changes.push(...yield* excludePlumbing(office, gathered.committed, excluded));
  }

  return excluded;
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));

/** A package's sync function failed (`hook`), or plugin delivery did (`plugins`): a full sync runs none of its later steps. */
export class SyncStopped extends Schema.TaggedError<SyncStopped>()("SyncStopped", {
  message: Schema.String,
  step: Schema.Literals(["hook", "plugins"]),
}) {}

/** Any failure, a defect included, stops plugin delivery. */
const anyFailure = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, unknown, R> => effect.pipe(Effect.catchDefect(defect => Effect.fail(defect)));

/**
 * Installs each package's desktop app panel on the machine the app runs on, and says how to remove
 * the panel of a package that left office.yaml. The app machine is looked up only when there is a
 * panel to handle; when it can't be reached, nothing is installed.
 */
const installPanels = Effect.fnUntraced(function* (office: Office, bundles: ReadonlyMap<string, string>, removed: Array<string>) {
  const panels = [...bundles].map(([name, bundle]) => ({ name, bundle }));

  if (panels.length === 0 && removed.length === 0) {
    return [];
  }

  const where = yield* locate();
  const names = panels.map((panel) => panelId(panel.name)).join(", ");

  if (where.kind === "unreachable") {
    return panels.length === 0 ? [] : [`not installing panels (${names}): ${where.reason}`];
  }

  const changes: Array<Change> = [];

  for (const panel of panels) {
    changes.push(...yield* installPanel(where.machine, office, panel));
  }

  for (const name of removed) {
    changes.push(yield* removalNote(where.machine, name));
  }

  return changes;
});
