import { pathToFileURL } from "node:url";
import { Effect, Result, Schema } from "effect";

import { canonicalJson } from "../../../sdk/applied-settings.ts";
import { loadSelection, Office as Project, replayDeclaration } from "../../../sdk/selection.ts";
import { Identity } from "../../../sdk/selection-data.ts";
import { absolute, digest, reader, savePrivate } from "../../launcher/records.ts";
import { sha256 } from "../../lib/hash.ts";
import { officeInfo, packageHost, packageLines } from "../../lifecycle-inputs.ts";
import { loadOffice, machineData, OfficeError } from "../../office.ts";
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

/** `packages` providers first where their declarations allow; a cycle keeps selection order. */
function loadingOrder<T>(packages: ReadonlyArray<T>, declared: ReadonlyMap<string, ReadonlyArray<string>>, name: (item: T) => string): Array<T> {
  const byName = new Map(packages.map(item => [name(item), item]));
  const ordered: Array<T> = [];
  const seen = new Set<string>();

  const visit = (item: T) => {
    if (seen.has(name(item))) {
      return;
    }
    seen.add(name(item));

    for (const dependency of declared.get(name(item)) ?? []) {
      const provider = byName.get(dependency);

      if (provider) {
        visit(provider);
      }
    }

    ordered.push(item);
  };

  for (const item of packages) {
    visit(item);
  }

  return ordered;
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

const stopRun = Effect.fnUntraced(function* (installation: Installation, run: HookRun, paths: ReadonlySet<string> | undefined, fallback?: Completed) {
  const { root } = installation;
  const ids = new Set(run.packages.map(item => item.id));
  const declared = new Map(run.packages.map(item => [item.id, [...item.requires, ...item.active.map(edge => edge.provider)]]));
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
    name: run.identity.name, state: run.state, plugins: [], packages: [], secrets: run.server ? { server: run.server } : {},
  });
  const problems = [...left].flatMap(([id, why]) => needed.has(id) ? [`package ${id}: left out of shutdown: ${why}`] : []);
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
    const host = yield* packageHost(office, name);
    const result = yield* packageLines(name, "down", () => down({
      office: officeInfo(office), machineData: machineData(office, name), settings: structuredClone(item.settings), host,
    }));
    if (!result.ok) {
      if (fallback) {
        yield* pendingHook(fallback, name);
      }
      problems.push(result.problem);
      continue;
    }
    if (!fallback) {
      yield* save(root, without(yield* pending(root), name));
    }
    for (const line of result.lines) {
      yield* say(line);
    }
  }
  return problems;
});

/** The launcher always attempts its independent native shutdown, even on failure here. */
export const shutdownApplied = Effect.fn("shutdown.applied")(function* (installation: Installation) {
  const { root } = installation;
  const runs = yield* pending(root);
  const started = new Set(runs.flatMap(run => run.owners));
  const completed = yield* Effect.result(readCompleted(installation));
  const paths = installation.collections.some(item => !item.commit) ? yield* authoringPaths(root) : undefined;
  const problems: Array<string> = [];
  for (const run of runs) {
    problems.push(...yield* stopRun(installation, run, paths));
  }
  if (Result.isFailure(completed)) {
    problems.push(completed.failure.message);
  } else {
    const others = completed.success.packages.map(item => item.id).filter(id => !started.has(id));
    problems.push(...yield* stopRun(installation, snapshot(completed.success, others), paths, completed.success));
  }
  if (problems.length) {
    return yield* invalid(`${problems.join("; ")}; restore matching code and run office down again`);
  }
});
