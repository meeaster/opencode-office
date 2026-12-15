import { join } from "node:path";
import { Effect, FileSystem, Schema, Stream } from "effect";
import type { Gathered } from "../../gather.ts";
import { officeInfo, runPackageHooks } from "../../lifecycle-inputs.ts";
import { installPanel, locate, panelId, removalNote } from "../../features/opencode/desktop.ts";
import { claim } from "../../features/machine/record.ts";
import { fileState, occupied, syncMachine } from "../../features/machine/owned-files.ts";
import { machineUse, machineReconciliation } from "../../features/machine/plan.ts";
import { syncTools } from "../../features/mise-integration/delivery.ts";
import { machineData, OfficeError } from "../../office.ts";
import type { Called } from "../sources/manifest-schema.ts";
import type { Office } from "../../office.ts";
import { publishAppliedSettings } from "../../applied-settings.ts";
import { publishToolsLocation } from "../../features/tools/applied.ts";
import { failure, isFailure } from "../../lib/change.ts";
import type { Change } from "../../lib/change.ts";
import type { SyncInputs } from "../../../sdk/index.ts";
import { PackageError } from "../../../sdk/index.ts";
import { excludedPath } from "../../exclude-plumbing.ts";

/**
 * Installs each package's desktop app panel on the machine the app runs on, and says how to remove
 * the panel of a package that was deselected. The app machine is looked up only when there is a
 * panel to handle; when it can't be reached, nothing is installed.
 */
export const installPanels = Effect.fn("publication.installPanels")(function* (office: Office, bundles: ReadonlyMap<string, string>, removed: Array<string>) {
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

export const checkMachine = Effect.fn("publication.checkMachine")(function* (office: Office, gather: Gathered) {
  const current = yield* claim(office);
  if (current.kind === "free") {
    return;
  }
  const { record } = current;
  if (current.kind === "other") {
    if ((yield* machineUse(office, gather)) === "none") {
      return;
    }
    return yield* new OfficeError({ message: `Machine already managed by ${record.office.dir}` });
  }
  const { wanted, problems } = yield* (yield* machineReconciliation).plan({ office, record, ...gather });
  for (const { file } of wanted) {
    const existing = record.files.find(entry => entry.path === file.path);
    if (existing ? (yield* fileState(existing)) === "changed" : yield* occupied(file.path)) {
      problems.push(`Refusing to replace changed or foreign machine file ${file.path}`);
    }
  }
  if (problems.length) {
    return yield* new OfficeError({ message: problems.join("; ") });
  }
});

export const prepareHooks = Effect.fn("publication.prepareHooks")(function* (office: Office, gathered: Gathered, temporary: string, resolutionKey: string) {
  const fs = yield* FileSystem.FileSystem;
  const prepared = new Map<string, (inputs: SyncInputs) => Called>();
  for (const { entry: { name }, settings, manifest } of gathered.packages) {
    if (manifest.prepareSync) {
      const stagingDir = join(temporary, "prepared", name);
      yield* fs.makeDirectory(stagingDir, { recursive: true });
      const publish = yield* manifest.prepareSync({
        office: officeInfo(office), entries: gathered.entries, machineData: machineData(office, name),
        settings: structuredClone(settings), stagingDir, resolutionKey,
      }).pipe(Effect.mapError(error => new OfficeError({ message: `package ${name}: its prepareSync failed: ${error.message}` })));
      prepared.set(name, publish);
    }
  }
  return prepared;
});

export const applyHooks = Effect.fn("publication.applyHooks")(function* (office: Office, gathered: Gathered, changes: Array<Change>, paths: Set<string>, prepared: Effect.Success<ReturnType<typeof prepareHooks>>) {
  // Each step's lines are recorded as it completes, so a later failure still reports them.
  for (const step of [publishAppliedSettings(office, gathered.inventory.installed), publishToolsLocation(office)]) {
    changes.push(...yield* step);
  }

  const exclude = (additions: ReadonlyArray<string>) => Effect.forEach(additions, path => Effect.fromResult(excludedPath(path)).pipe(Effect.tap(checked => Effect.sync(() => paths.add(checked)))), { discard: true }).pipe(Effect.mapError(error => new PackageError({ message: error.message })));
  const hooks = Stream.concat(
    runPackageHooks(office, gathered, { phase: "sync", exclude }),
    runPackageHooks(office, gathered, { phase: "publish", exclude, prepared }),
  );

  // One package's sync function at a time, in load order; the first that fails stops the rest.
  yield* Stream.runForEach(hooks, result => result.ok ? Effect.sync(() => changes.push(...result.lines)) : Effect.fail(new OfficeError({ message: result.problem })));

  changes.push(...yield* syncTools(office, gathered.packages, [...gathered.selected]));
  if (!changes.some(isFailure) && (yield* machineUse(office, gathered)) !== "none") {
    changes.push(...yield* syncMachine(office, yield* machineReconciliation, gathered));
  }
});

type RunItem = (output: (line: string) => void) => Called;
const Items = Schema.Array(Schema.Struct({
  item: Schema.NonEmptyString,
  run: Schema.declare((value: unknown): value is RunItem => typeof value === "function"),
})).check(Schema.makeFilter(items => new Set(items.map(item => item.item)).size === items.length, { message: "duplicate full-sync item" }));
const ItemResult = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true), summary: Schema.optional(Schema.String) }),
  Schema.Struct({ ok: Schema.Literal(false), reason: Schema.NonEmptyString }),
]);

/** The installed project already has its callbacks; running another reader would evaluate a different selection. */
export const fullSyncHooks = Effect.fn("publication.fullSyncHooks")(function* (office: Office, gathered: Gathered, verbose: boolean) {
  const changes: Array<Change> = [];
  const work: Array<{ name: string; item: string; run: RunItem }> = [];

  for (const { entry: { name }, manifest, settings } of gathered.packages) {
    if (manifest.fullSync) {
      yield* manifest.fullSync({ office: officeInfo(office), machineData: machineData(office, name), settings: structuredClone(settings), verbose }).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Items)),
        Effect.match({
          onFailure: error => { changes.push(failure(`FAILED package ${name}: ${error.message}`)); },
          onSuccess: items => { work.push(...items.map(item => ({ ...item, name }))); },
        }),
      );
    }
  }
  const lines = yield* Effect.forEach(work, ({ name, item, run }) => Effect.gen(function* () {
    const output: Array<Change> = [];
    const label = `package ${name}: ${item}`;
    const failed = (reason: string) => failure(`FAILED ${label}: ${reason}`);
    const result = yield* run(line => output.push(`${label}: ${line}`)).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(ItemResult)),
      Effect.match({
        onFailure: error => failed(error.message),
        onSuccess: value => value.ok ? value.summary && `${label}: ${value.summary}` : failed(value.reason),
      }),
    );
    return result ? [...output, result] : output;
  }), { concurrency: 8 });

  return [...changes, ...lines.flat()];
});
