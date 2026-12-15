import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Effect, FileSystem, Schema } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { toolsLocationPath } from "../features/tools/applied.ts";
import { appliedSettingsPath } from "../../sdk/applied-settings.ts";
import type { Entries } from "../../sdk/index.ts";
import { prepareAppliedSettings } from "../applied-settings.ts";
import { pulledFolder } from "../bound-paths.ts";
import { desiredObservation } from "../desired.ts";
import type { DesiredProject } from "../desired.ts";
import { excludeAppliedSettings, excludePlumbing, gitMarkerAbove, updateExcluded } from "../exclude-plumbing.ts";
import { readCompose } from "../features/recovery/native.ts";
import { appliedServices } from "../features/compose/services.ts";
import { fragmentOwner } from "../features/mise-integration/delivery.ts";
import { claimAssetProblems, destinationProblems, recipeSystem } from "../features/mise-integration/projection.ts";
import { requirePluginDestination, withdrawCloneLinks } from "../features/opencode/delivery.ts";
import { preparePlugins } from "../features/opencode/typed-delivery.ts";
import { planUnmet } from "../features/tools/host.ts";
import type { Gathered } from "../gather.ts";
import { runGit } from "../git.ts";
import { writeDesired, writeSynced } from "../inspection.ts";
import { changeText, isFailure } from "../lib/change.ts";
import type { Change } from "../lib/change.ts";
import { renameNoReplace } from "../lib/no-replace.ts";
import { checkPath } from "../loader/installed/paths.ts";
import { checkRetirement } from "../loader/lifecycle/shutdown.ts";
import { applyHooks, checkMachine, fullSyncHooks, installPanels, leaseProjectPublication, prepareHooks } from "../loader/publication/publish.ts";
import { selectsPackage } from "../office.ts";
import type { Office } from "../office.ts";
import { OfficeError } from "../office-error.ts";
import { regularText } from "../project/policy.ts";
import type { Stage } from "../report/index.ts";
import { requireResolutions } from "../resolutions.ts";
import { bindTools, runtimeOffice, sharedBinding } from "../runtime-policy.ts";
import { Name } from "../schema.ts";
import { editLock, lockSections, readLockText } from "../versions.ts";
import { fingerprint, resolutionKey } from "../typed-publication/inputs.ts";
import { beginApplication, completeApplication, projectedJobs, readCompleted, recordPath } from "../typed-publication/record.ts";
import { packageDigest, stagePackages } from "../typed-publication/stage.ts";
import type { StagedPackage } from "../typed-publication/stage.ts";

const problem = (message: string) => new OfficeError({ message });
const failChanges = (changes: ReadonlyArray<Change>) => {
  const failures = changes.flatMap(line => isFailure(line) ? [changeText(line)] : []);
  return failures.length ? Effect.fail(problem(failures.join("; "))) : Effect.void;
};

// A retry may inspect ownership from an incomplete application, never replay its callbacks.
const Ownership = Schema.Struct({
  format: Schema.Literal(1),
  root: Schema.String,
  token: Schema.NonEmptyString,
  phase: Schema.Literals(["applying", "complete"]),
  deliveries: Schema.Record(Name, Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))),
});

const prior = Effect.fnUntraced(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* recordPath(root);
  const info = yield* checkPath(path, "file");
  if (!info) {
    return undefined;
  }
  if ((info.mode & 0o077) || (yield* fs.realPath(path)) !== path) {
    return yield* problem(`Expected a private application record without redirects: ${path}`);
  }
  const record = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Ownership))(yield* fs.readFileString(path)).pipe(
    Effect.mapError(() => problem(`Invalid application ownership at ${path}`)),
  );
  if (record.root !== root) {
    return yield* problem(`Application record belongs to another office: ${path}`);
  }
  if (record.phase === "complete") {
    yield* readCompleted(root);
  }
  return record;
});

const nativeInputs = (dir: string) => Effect.all([
  readLockText(dir), regularText(join(dir, "skills.lock")), regularText(join(dir, "machine.mise.toml")),
], { concurrency: 3 });

const destinations = Effect.fnUntraced(function* (office: Office, opencode: boolean) {
  const dir = office.dir;
  if (opencode) {
    yield* requirePluginDestination(office);
  }
  for (const path of [".office", pulledFolder, ".office/tmp", ".office/resolved", ".office/resolved/checkout-leases", ".office/runtime", ".office/mise"]) {
    yield* checkPath(join(dir, path), "folder");
  }
  for (const path of ["office.lock", "skills.lock", "machine.mise.toml", toolsLocationPath, appliedSettingsPath, ".office/runtime/synced.json", ".office/runtime/desired.json"]) {
    yield* checkPath(join(dir, path), "file");
  }

  if (yield* gitMarkerAbove(dir)) {
    const tracked = yield* runGit(["ls-files", "-z", "--cached", "--", pulledFolder, ".office/runtime", ".office/mise"], dir);
    if (tracked.status || tracked.stdout) {
      return yield* problem(`Cannot publish tracked or unverifiable Office outputs: ${tracked.stdout.split("\0")[0] || tracked.stderr.trim()}`);
    }
  }
});

const replacements = Effect.fnUntraced(function* (office: Office, staged: ReadonlyArray<StagedPackage>, previous?: typeof Ownership.Type) {
  const selected = new Map(staged.map(item => [item.id, item]));
  const old = new Map(Object.entries(previous?.deliveries ?? {}));
  const services = yield* appliedServices(office);
  const changes: Array<{ id: string; root: string; present: boolean; incoming?: string; withdrawServices: boolean }> = [];
  for (const id of new Set([...old.keys(), ...selected.keys()])) {
    const root = join(office.dir, pulledFolder, id);
    const incoming = selected.get(id);
    const present = !!(yield* checkPath(root, "folder"));
    const receipt = old.get(id);

    if (present && (!receipt || (yield* packageDigest(root)) !== receipt)) {
      return yield* problem(`Package ${id}: ${root} is unowned or changed since sync; move it aside before replacing or withdrawing it`);
    }
    const withdrawServices = !incoming && services.has(id);
    if (withdrawServices && (yield* readCompose(office.dir))?.files.some(file => file.path === join(office.state, "packages", id, "include.yaml"))) {
      return yield* problem(`Package ${id} still has applied services; run office down, then office sync`);
    }
    if (withdrawServices || (present ? incoming?.digest !== receipt : incoming !== undefined)) {
      changes.push({ id, root, present, incoming: incoming?.folder, withdrawServices });
    }
  }
  return changes;
});

function view(gather: Gathered, staged: ReadonlyArray<StagedPackage>, path: "folder" | "root"): Gathered {
  const byName = new Map(staged.map(item => [item.id, item]));
  function location(owner: string) {
    const item = byName.get(owner);
    if (!item) {
      throw new Error(`Missing staged package ${owner}`);
    }
    return { folder: item[path], root: item.root };
  }
  const entries: Entries = registry => gather.entries(registry).map(row => ({ ...row, ...location(row.owner) }));
  const packages = gather.packages.map(item => ({ ...item, dir: location(item.entry.name).folder }));
  return { ...gather, entries, packages, inventory: { ...gather.inventory, installed: packages } };
}

const preflight = Effect.fnUntraced(function* (office: Office, gather: Gathered) {
  const issues: Array<string> = [];
  for (const item of gather.packages) {
    const id = item.entry.name;
    if (item.claims.recipe) {
      item.system = yield* recipeSystem(item, item.claims.recipe);
    }
    issues.push(...yield* claimAssetProblems(item));
    const fragment = join(office.dir, ".office/mise", `${id}.toml`);
    if ((yield* checkPath(fragment, "file")) && (yield* fragmentOwner(fragment)) !== id) {
      issues.push(`${fragment} is not owned by ${id}`);
    }
  }
  issues.push(...yield* destinationProblems(office, gather.packages));
  if (issues.length) {
    return yield* problem(issues.join("; "));
  }
  return yield* projectedJobs({ office, gather });
});

type Options = {
  packagesOnly: boolean;
  stage?: Stage;
  verbose?: boolean;
  refreshClones?: Effect.Effect<Array<Change>, OfficeError, FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner>;
};

export const publishProject = Effect.fn("publication.publishProject")(function* (project: DesiredProject, fingerprintBefore: string, options: Options) {
  const { office, gather, selection, installation } = project;
  const { dir } = office;
  const fs = yield* FileSystem.FileSystem;
  const changes: Array<Change> = [];
  const { stage } = options;
  if (stage) {
    yield* Effect.addFinalizer(() => Effect.forEach(changes, line =>
      isFailure(line) ? stage.error(line.failure) : stage.note(line), { discard: true }));
  }
  if (!gather.complete || gather.unread.size || gather.problems.length || gather.names.length ||
      selection.packages.length !== gather.packages.length || selection.packages.some((pkg, i) => gather.packages[i].entry.name !== pkg.id)) {
    return yield* problem("Cannot publish an incomplete or inconsistent gathering");
  }
  yield* destinations(office, selectsPackage(office, "opencode"));
  const previous = yield* prior(dir);
  const inputs = yield* nativeInputs(dir);
  const sections = lockSections(inputs[0]);
  if (sections.unknown) {
    return yield* sections.unknown;
  }
  for (const section of [sections.runtime, sections.tools]) {
    if (!section.ok) {
      return yield* section.error;
    }
  }
  const resolved = yield* runtimeOffice(office);
  yield* requireResolutions(office, gather, "sync");
  const observation = yield* desiredObservation(project);
  yield* fs.makeDirectory(join(dir, ".office/tmp"), { recursive: true });
  const temporary = yield* fs.makeTempDirectoryScoped({ directory: join(dir, ".office/tmp"), prefix: "typed-" });
  const staged = yield* stagePackages(office, gather.packages, temporary);
  const candidate = view(gather, staged, "folder");
  const jobs = yield* preflight(office, candidate);
  const resolution = yield* resolutionKey(dir, installation.graph);
  const prepared = yield* prepareHooks(resolved, candidate, temporary, resolution);
  const plugins = selectsPackage(office, "opencode") ? yield* preparePlugins(office, gather, temporary, staged, resolution) : undefined;
  const delivered = view(candidate, staged, "root");
  yield* checkMachine(resolved, delivered);
  const tools = yield* planUnmet(resolved, candidate.packages);
  if (tools.failures.length) {
    return yield* problem(tools.failures.join("; "));
  }
  const panels = new Map<string, string>();
  for (const item of staged) {
    const panel = gather.assets.get(item.id)?.panel;
    if (panel) {
      panels.set(item.id, join(item.root, panel));
    }
  }

  yield* leaseProjectPublication(dir);
  yield* destinations(office, selectsPackage(office, "opencode"));
  if ((yield* fingerprint(dir)) !== fingerprintBefore || !isDeepStrictEqual(yield* prior(dir), previous) || !isDeepStrictEqual(yield* nativeInputs(dir), inputs)) {
    return yield* problem("Publication superseded: project inputs, applied record, locks or machine.mise.toml changed; retry sync");
  }
  yield* checkRetirement(dir, gather.selected);
  const plan = yield* replacements(office, staged, previous);
  yield* prepareAppliedSettings(office);
  changes.push(...yield* excludeAppliedSettings(office));
  yield* failChanges(changes);
  if (plugins?.paths.length) {
    changes.push(...yield* updateExcluded(office, { add: plugins.paths.map(path => path + "/") }));
  }
  yield* writeDesired(dir, observation);

  const pending = yield* beginApplication({ office, gather: candidate, selection, installation, staged, jobs, fingerprint: fingerprintBefore });
  const status = {
    name: office.name, fingerprint: observation.fingerprint, packages: observation.packages, jobs: observation.jobs,
    socketFirewall: office.socketFirewall, minimumReleaseAge: office.tools.minimumReleaseAge, warnings: 0,
  };
  yield* writeSynced(dir, { ...status, phase: "incomplete", fullSync: "skipped" });
  yield* fs.makeDirectory(join(dir, pulledFolder), { recursive: true });
  yield* fs.makeDirectory(join(temporary, "retired"));
  yield* Effect.uninterruptible(Effect.gen(function* () {
    for (const { id, root, present, incoming, withdrawServices } of plan) {
      if (withdrawServices) {
        yield* fs.remove(join(office.state, "packages", id), { recursive: true });
      }
      if (present) {
        yield* fs.rename(root, join(temporary, "retired", id));
      }
      if (incoming) {
        yield* renameNoReplace(incoming, root);
      }
      changes.push(`${incoming ? "installed" : "withdrew"} ${pulledFolder}/${id}`);
    }
  }));
  const policy = sharedBinding(office, candidate.packages);
  yield* editLock(dir, sections => {
    sections.tools = bindTools(tools.edit?.(sections.tools) ?? sections.tools, policy);
  }, { leased: true });
  changes.push(...tools.lines);
  const excluded = new Set<string>();
  yield* applyHooks(resolved, delivered, changes, excluded, prepared);
  yield* failChanges(changes);
  if (plugins) {
    changes.push(...yield* plugins.deliver(), ...yield* installPanels(office, panels, []));
    yield* failChanges(changes);
  }
  changes.push(...yield* withdrawCloneLinks(office), ...yield* excludePlumbing(office, gather.committed, [...excluded]));
  yield* failChanges(changes);
  yield* completeApplication(pending);
  yield* writeSynced(dir, { ...status, phase: "complete", fullSync: "skipped" });
  if (!options.packagesOnly) {
    yield* Effect.gen(function* () {
      if (plugins && options.refreshClones) {
        changes.push(...yield* options.refreshClones);
      }
      changes.push(...yield* fullSyncHooks(office, delivered, options.verbose ?? false), ...yield* excludePlumbing(office, gather.committed, [...excluded]));
    }).pipe(Effect.tapError(() => writeSynced(dir, { ...status, phase: "complete", fullSync: "failed" })));
    yield* writeSynced(dir, { ...status, phase: "complete", fullSync: changes.some(isFailure) ? "failed" : "complete" });
  }
  return changes;
}, Effect.scoped, Effect.mapError(error => problem(error.message)));
