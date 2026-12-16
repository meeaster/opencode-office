import { pathToFileURL } from "node:url";
import { Effect, Result, Schema } from "effect";

import { canonicalJson } from "../../../sdk/applied-settings.ts";
import { loadSelection, Office as Project, replayDeclaration } from "../../../sdk/selection.ts";
import { Identity } from "../../../sdk/selection-data.ts";
import { absolute, digest, reader, savePrivate } from "../../launcher/records.ts";
import { sha256 } from "../../lib/hash.ts";
import { dependencies, loadingOrder, officeInfo, packageLines } from "../../lifecycle-inputs.ts";
import { loadOffice, machineData, OfficeError } from "../../office.ts";
import type { Office } from "../../office.ts";
import type { Installation } from "../../project/receipt.ts";
import { Name } from "../../schema.ts";
import { authoringPaths } from "../../typed-publication/inputs.ts";
import { Binding, bindingSource, matchesBinding, readCompleted } from "../../typed-publication/record.ts";
import type { Completed } from "../../typed-publication/record.ts";
import { effectDefinition, sameEffect } from "../definitions/inventory.ts";
import type { PackageManifest } from "../sources/manifest-schema.ts";
import { parseManifest } from "../sources/manifest-schema.ts";
import { say } from "../../report/index.ts";

/** Adds to `left` every package that depends on one in it, at any depth, with why. */
function dependents(left: Map<string, string>, declared: ReadonlyMap<string, ReadonlyArray<string>>): void {
  for (let grew = true; grew;) {
    grew = false;

    for (const [name, needs] of declared) {
      const provider = needs.find(dependency => left.has(dependency));

      if (provider === undefined || left.has(name)) {
        continue;
      }
      left.set(name, `depends on package ${provider}, which is left out`);
      grew = true;
    }
  }
}

const HookRun = Schema.Struct({
  token: Schema.NonEmptyString, graph: digest, coreRevision: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/)),
  identity: Identity, state: absolute, server: Schema.optionalKey(Schema.NonEmptyString),
  packages: Schema.Array(Binding), owners: Schema.Array(Name),
});
type HookRun = typeof HookRun.Type;

const Stops = Schema.Struct({ format: Schema.Literal(1), root: absolute, runs: Schema.Array(HookRun), checksum: digest });
const readStops = reader("pending-hooks", Stops);
const invalid = (message: string) => new OfficeError({ message });

function snapshot(record: Completed, owners: ReadonlyArray<string>): HookRun {
  const { token, graph, coreRevision, identity, packages, office } = record;
  const run = { token, graph, coreRevision, identity, packages, state: office.state, owners };
  return office.secrets?.server ? { ...run, server: office.secrets.server } : run;
}

const pending = Effect.fnUntraced(function* (root: string) {
  const data = yield* readStops(root);
  const runs = data?.runs ?? [];
  const owners = runs.flatMap(run => run.owners);
  if ((data && (data.root !== root || data.checksum !== sha256(canonicalJson(runs)))) || owners.length !== new Set(owners).size || runs.some(run => {
    const ids = new Set(run.packages.map(pkg => pkg.id));
    return run.state === root || run.state.startsWith(root + "/") || run.packages.length !== ids.size ||
      run.owners.some(name => !ids.has(name)) || run.packages.some(pkg => pkg.id !== pkg.metadata.id ||
        [...pkg.requires, ...pkg.active.map(edge => edge.provider)].some(name => !ids.has(name)));
  })) {
    return yield* invalid(`Inconsistent pending hook record for ${root}`);
  }
  return runs;
});

const save = (root: string, runs: ReadonlyArray<HookRun>) => savePrivate(root, "pending-hooks", {
  format: 1, root, runs, checksum: sha256(canonicalJson(runs)),
});
const without = (runs: ReadonlyArray<HookRun>, owner: string) => runs.flatMap(run => {
  const owners = run.owners.filter(name => name !== owner);
  return owners.length ? [{ ...run, owners }] : [];
});

/** Record the binding before the hook, including when the hook only partly starts. */
export const pendingHook = Effect.fn("shutdown.pendingHook")(function* (record: Completed, owner: string) {
  if (!record.packages.some(item => item.id === owner)) {
    return yield* invalid(`Cannot bind unrecorded package ${owner} for shutdown`);
  }
  const runs = without(yield* pending(record.root), owner);
  const current = runs.find(run => run.token === record.token);
  const owners = [...(current?.owners ?? []), owner];
  yield* save(record.root, [...runs.filter(run => run !== current), snapshot(record, owners)]);
});

/** The packages whose down hook a recorded up left pending, from a validated record. */
export const pendingOwners = Effect.fn("shutdown.pendingOwners")(function* (root: string) {
  return (yield* pending(root)).flatMap(run => run.owners);
});

export const checkRetirement = Effect.fn("shutdown.checkRetirement")(function* (dir: string, selected: ReadonlySet<string>) {
  const retired = (yield* pending(dir)).flatMap(run => run.owners.filter(owner => !selected.has(owner)));
  if (retired.length) {
    return yield* invalid(`Cannot retire ${retired.join(", ")} with pending down hooks; restore matching code and run office down before removing them`);
  }
});

const restoreOne = Effect.fnUntraced(function* (root: string, run: HookRun, item: typeof Binding.Type, file: string, ids: ReadonlySet<string>) {
  const url = pathToFileURL(file).href;
  const selection = yield* Effect.tryPromise({
    try: () => loadSelection(async () => ({
      default: Project.define(run.identity, Effect.asVoid(replayDeclaration(url, await import(url), item.input))),
    }), root),
    catch: cause => invalid(cause instanceof Error ? cause.message : String(cause)),
  });
  const [actual] = selection.packages;
  if (!actual || selection.packages.length !== 1 || !matchesBinding(actual, item, ids)) {
    return yield* invalid("declaration or settings changed");
  }
  const parsed = yield* Effect.try({
    try: () => parseManifest(item.id, effectDefinition(item.id, actual.definition)),
    catch: cause => invalid(String(cause)),
  });
  return yield* Effect.fromResult(Result.mapError(parsed, errors => invalid(errors.join("; "))));
});

/** A restored down hook to call: its package, the office and settings it gets, and the completed record when it comes from there rather than a pending run. */
type Stop = { name: string; office: Office; settings: typeof Binding.Type["settings"]; down: NonNullable<PackageManifest["down"]>; fallback?: Completed };

/** Restores the down hooks of `run`'s owners, providers first; a package left out is a problem. */
const restoreRun = Effect.fnUntraced(function* (installation: Installation, run: HookRun, paths: ReadonlySet<string> | undefined, fallback?: Completed) {
  const { root } = installation;
  const ids = new Set(run.packages.map(item => item.id));
  const declared = dependencies(run.packages);
  const needed = new Set(run.owners);
  for (const owner of needed) {
    for (const dependency of declared.get(owner) ?? []) {
      needed.add(dependency);
    }
  }
  const items = run.packages.filter(item => needed.has(item.id));
  const left = new Map<string, string>();
  const files = new Map<string, string>();
  const manifests = new Map<string, PackageManifest>();
  for (const item of items) {
    const checked = yield* Effect.result(Effect.gen(function* () {
      if (installation.graph !== run.graph || installation.coreRevision !== run.coreRevision) {
        return yield* invalid("installed graph changed");
      }
      const source = yield* bindingSource(installation, item, paths);
      if (source.digest !== item.digest) {
        return yield* invalid("package contents changed");
      }
      yield* sameEffect(source.file);
      return source.file;
    }));
    if (Result.isFailure(checked)) {
      left.set(item.id, checked.failure.message);
    } else {
      files.set(item.id, checked.success);
    }
  }
  dependents(left, declared);
  for (const item of loadingOrder(items, declared, pkg => pkg.id)) {
    const file = files.get(item.id);
    if (!file || left.has(item.id)) {
      continue;
    }
    const read = yield* Effect.result(restoreOne(root, run, item, file, ids));
    if (Result.isFailure(read)) {
      left.set(item.id, read.failure.message);
      dependents(left, declared);
    } else {
      manifests.set(item.id, read.success);
    }
  }

  const office = yield* loadOffice(root, {
    name: run.identity.name, state: run.state, packages: [], secrets: run.server ? { server: run.server } : {},
    ...(run.identity.git && { git: run.identity.git }),
  });
  const problems = [...left].flatMap(([id, why]) => needed.has(id) ? [`package ${id}: left out of shutdown: ${why}`] : []);
  const stops: Array<Stop> = [];
  for (const item of items) {
    const name = item.id;
    if (!run.owners.includes(name) || left.has(name)) {
      continue;
    }
    const down = manifests.get(name)?.down;
    if (!down) {
      if (!fallback) {
        problems.push(`package ${name}: missing recorded down hook`);
      }
      continue;
    }
    stops.push({ name, office, settings: item.settings, down, ...(fallback && { fallback }) });
  }
  return { problems, stops, declared };
});

/** Calls one restored down hook and records what it did: a pending run's owner leaves the record once it succeeds; a completed record's is recorded pending when it fails. */
const stopOne = Effect.fnUntraced(function* (root: string, { name, office, settings, down, fallback }: Stop) {
  const result = yield* packageLines(name, "down", () => down({
    office: officeInfo(office), machineData: machineData(office, name), settings: structuredClone(settings),
  }));
  if (!result.ok) {
    if (fallback) {
      yield* pendingHook(fallback, name);
    }
    return [result.problem];
  }
  if (!fallback) {
    yield* save(root, without(yield* pending(root), name));
  }
  for (const line of result.lines) {
    yield* say(line);
  }
  return [];
});

/** The launcher always attempts its independent native shutdown, even on failure here. */
export const shutdownApplied = Effect.fn("shutdown.applied")(function* (installation: Installation) {
  const { root } = installation;
  const runs = yield* pending(root);
  const started = new Set(runs.flatMap(run => run.owners));
  const completed = yield* Effect.result(readCompleted(installation));
  const paths = installation.collections.some(item => !item.commit) ? yield* authoringPaths(root) : undefined;
  const restored = [];
  for (const run of runs) {
    restored.push(yield* restoreRun(installation, run, paths));
  }
  const problems = restored.flatMap(run => run.problems);
  if (Result.isFailure(completed)) {
    problems.push(completed.failure.message);
  } else {
    const others = completed.success.packages.map(item => item.id).filter(id => !started.has(id));
    restored.push(yield* restoreRun(installation, snapshot(completed.success, others), paths, completed.success));
    problems.push(...restored.at(-1)?.problems ?? []);
  }
  // Every hook to call, from pending runs and the completed record alike, in the reverse of up's order.
  const declared = new Map<string, Array<string>>();
  for (const [id, needs] of restored.flatMap(run => [...run.declared])) {
    declared.set(id, [...new Set([...declared.get(id) ?? [], ...needs])]);
  }
  for (const stop of loadingOrder(restored.flatMap(run => run.stops), declared, item => item.name).reverse()) {
    problems.push(...yield* stopOne(root, stop));
  }
  if (problems.length) {
    return yield* invalid(`${problems.join("; ")}; restore matching code and run office down again`);
  }
});
