// The one gathering of what packages register: every selected package's definition is read and its
// settings checked; when every package's settings are valid, every setup runs, each followed by its
// integrations whose provider this selection selects (never decided from links); then every entry is
// validated against its registry and checked against the registry's key, and each package's machine
// entries become its claims. Commands, help, sync's admission and `office check` all gather this way,
// once per evaluated package set, and each decides what a problem means. Nothing is read from an
// earlier run, and nothing is saved for a later one.
import { Effect, Result, Schema } from "effect";

import type { Entries, PackageSource, RegistryRef, SettingValue } from "../sdk/index.ts";
import { Settings as SecretsSettings } from "../packages/secrets/declared.ts";
import { isEnvironment, secrets } from "../packages/secrets/handles.ts";
import { cron } from "../packages/cron/handles.ts";
import { mise } from "../packages/mise-integration/handles.ts";
import { opencode } from "../packages/opencode/handles.ts";
import { tools } from "../packages/tools/handles.ts";
import { floors } from "../packages/office/floors.ts";
import { compareToolVersions } from "./features/tools/versions.ts";
import { contributedAssets } from "./features/opencode/assets.ts";
import type { AssetPaths } from "./features/opencode/assets.ts";
import { destinationProblems, machineCollection, project, recipeSystem } from "./features/mise-integration/projection.ts";
import type { ProjectedPackage } from "./features/mise-integration/projection.ts";
import { installRegistryMise } from "./features/tools/mise/pinned.ts";
import { forAdmission } from "./features/tools/registry.ts";
import { toolProblems } from "./features/tools/admission.ts";
import { declaredCommands, nameProblems } from "./command-table.ts";
import { isClaim } from "./registry-claim.ts";
import type { NameProblem, RegisteredCommand } from "./command-table.ts";
import type { Office } from "./office.ts";
import { OfficeError, selectsPackage } from "./office.ts";
import { ServerVariable } from "./schema.ts";
import { packageDeliveryDir } from "./bound-paths.ts";
import { problemLine } from "./loader/definitions/inventory.ts";
import type { InstalledPackage, InstalledPackages } from "./loader/definitions/inventory.ts";
import { registerPackages } from "./loader/definitions/registration.ts";
import { decodeEntry } from "./loader/definitions/settings.ts";
import type { PackageProblem } from "./loader/sources/selection.ts";
import { packageVariablePrefix, settingProperties, settingVariable } from "./loader/sources/manifest-schema.ts";
import type { PackageManifest, RegistryHandle } from "./loader/sources/manifest-schema.ts";

/** A loaded package with the claims from its setup, including its effective system recipe. */
export type GatheredPackage = ProjectedPackage;

/** A command a definition declares, with its package and that package's settings in this run (undefined when they are invalid). */
export type DeclaredCommand = { owner: string; command: RegisteredCommand; settings?: Record<string, SettingValue> };

/** A problem of the gathering: the packages it belongs to, and what it is. `named` messages already name their owners. */
export type GatherProblem = PackageProblem & { named?: true };

/** Who added an entry, as the loader knows it, never from the entry: the package, its namespace and settings in this run, the folder it loaded from and its delivery folder. */
type Contributor = { source: PackageSource; owner: string; namespace: string; settings: Record<string, SettingValue>; folder: string; root: string };

/** A validated entry: its registry, its frozen value, and who added it. */
export type Entry = Contributor & { id: string; value: unknown };

/** A package whose setup ran: its name, namespace and settings, the folder its definition loaded from, its delivery folder, and what it registered. */
export type SetUp = Effect.Success<ReturnType<typeof registerPackages>>[number];

export type Gathered = {
  /** Every package selected for this evaluation, loaded or not. */
  selected: Set<string>;
  /** Selected and not read: what each of them registers is unknown. */
  unread: Set<string>;
  /** Every package that read, with its settings, whether or not its setup ran: for what needs definitions only. */
  inventory: InstalledPackages;
  /** The packages whose setup ran and whose entries parsed, each with its claims. */
  packages: Array<GatheredPackage>;
  /** The commands the definitions declare, whether or not setup ran. */
  commands: Array<DeclaredCommand>;
  /** Names that break the command naming rule; each consumer decides which matter. */
  names: Array<NameProblem>;
  /** What failed to load, set up or parse, and keys claimed twice, each with its owners. */
  problems: Array<GatherProblem>;
  /** The problems the check before loading found; with any, nothing loaded. */
  blocked?: Array<PackageProblem>;
  /** No problem and nothing unread: only then do registries say what every package registered. */
  complete: boolean;
  /** The folders under .office/ the definitions declare committed, sorted, whether or not setup ran. */
  committed: Array<string>;
  /** Reads a registry; throws when the gathering is incomplete. */
  entries: Entries;
  /**
   * What each package registered with OpenCode, by package, read from every package whose
   * registrations parsed without a problem, even while another package is unread: native delivery
   * and its admission only, never handed to package code.
   */
  assets: ReadonlyMap<string, AssetPaths>;
};

export function publishedView(office: Office, gathered: Gathered): Gathered {
  function published<T extends InstalledPackage>(item: T): T {
    const dir = packageDeliveryDir(office.dir, item);

    if (dir === item.dir) {
      return item;
    }

    return { ...item, dir };
  }

  return { ...gathered, packages: gathered.packages.map(published), inventory: { ...gathered.inventory, installed: gathered.inventory.installed.map(published) } };
}

/** One line for a gathering problem. */
export function problemText(problem: GatherProblem) {
  return problem.named ? problem.message : problemLine(problem);
}

/** One line per distinct problem, in order. */
export function problemLines(problems: ReadonlyArray<GatherProblem>) {
  return [...new Set(problems.map(problemText))];
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

export const gatherCandidate = Effect.fn("gather.gatherCandidate")(function* (office: Office, inventory: InstalledPackages, setup?: { installDeps: boolean }) {
  const admission = yield* forAdmission(office);
  if (setup?.installDeps && selectsPackage(office, "tools")) {
    yield* installRegistryMise(admission);
  }
  const gather = yield* gatherInventory(admission, inventory);
  if (!gather.complete) {
    return yield* new OfficeError({ message: problemLines(gather.problems).join("; ") });
  }
  return gather;
});

export const gatherInventory = Effect.fn("gather.gatherInventory")(function* (office: Office, inventory: InstalledPackages) {
  const problems: Array<GatherProblem> = inventory.problems.map(({ packages, message }) => ({ packages, message }));
  const settings = new Map(inventory.installed.map(item => [item.entry.name, item.settings]));
  const commands = [...inventory.definitions].flatMap(([owner, manifest]) => declaredCommands(manifest).map(command => ({ owner, command, settings: settings.get(owner) })));
  const committed = committedFolders(inventory.definitions);
  const names = nameProblems(commands);

  problems.push(...committed.problems);
  if (names.length || problems.length) {
    return yield* new OfficeError({ message: [...names.map(item => item.message), ...problemLines(problems)].join("; ") });
  }

  const setUp = yield* registerPackages(office, inventory, (name, error) => {
    problems.push({ packages: [name], message: message(error) });
  });

  if (problems.length) {
    return yield* new OfficeError({ message: problemLines(problems).join("; ") });
  }
  const required = [tools.requirements, tools.providers, mise.startup, mise.tasks, mise.installs, mise.recipes, opencode.plugins, opencode.panels, opencode.config, secrets, cron.jobs];
  for (const handle of required) {
    const owner = handle.id.split(".")[0];
    if (!selectsPackage(office, owner)) {
      continue;
    }
    const actual = setUp.find(item => item.name === owner)?.registered.registries.get(handle.id);
    if (actual !== handle) {
      return yield* new OfficeError({ message: `${handle.id}: ${actual ? "expected the canonical registry" : "expected registration missing"}; nothing published` });
    }
  }

  const parsed = parseEntries(setUp, new Map(inventory.installed.map(item => [item.entry.name, item.manifest.secrets])), new Map(inventory.installed.map(item => [item.entry.name, Object.keys(settingProperties(item.manifest.settings)).map(setting => settingVariable(item.manifest.namespace, setting))])));
  const packages: Array<GatheredPackage> = [];

  problems.push(...parsed.problems, ...environmentProblems(parsed.entries, setUp, office));

  const requirements = readEntries(parsed.entries, tools.requirements).filter(row => row.owner === "office");
  for (const [name, minimum] of Object.entries(selectsPackage(office, "office") ? floors : {})) {
    const tool = requirements.find(row => row.value.name === name)?.value;
    const bins = name === "age" ? [name, "age-keygen"] : [name];
    if (!tool || (compareToolVersions(tool.minimum, minimum) ?? -1) < 0 || bins.some(bin => !tool.bin.includes(bin))) {
      problems.push({ packages: ["office"], message: `must require ${name} >= ${minimum} with ${bins.join(", ")}` });
    }
  }

  // Each package whose additions parsed gets its machine claims; any failure is that package's problem.
  for (const item of inventory.installed) {
    const rows = parsed.rows.get(item.entry.name);

    if (!rows) {
      continue;
    }

    const projected = yield* Effect.result(Effect.gen(function* () {
      const projection = yield* Effect.fromResult(project(item, rows.filter(row => machineCollection(row.id))));

      if (projection.claims.recipe) {
        projection.system = yield* recipeSystem(item, projection.claims.recipe).pipe(Effect.mapError(message));
      }

      return projection;
    }));

    if (Result.isSuccess(projected)) {
      packages.push({ ...item, ...projected.success });
    } else {
      problems.push({ packages: [item.entry.name], message: projected.failure });
    }
  }

  // Shared tools are checked across every package whose claims parsed, before anything uses them.
  if (!problems.length) {
    problems.push(...yield* toolProblems(office, packages));
  }
  if (!problems.length) {
    const conflicts = yield* destinationProblems(office, packages);
    if (conflicts.length) {
      return yield* new OfficeError({ message: conflicts.join("; ") });
    }
  }

  const added = parsed.entries;
  const failed = new Set(problems.flatMap(problem => problem.packages));
  const native = added.filter(row => parsed.rows.has(row.owner) && !failed.has(row.owner));
  const complete = !inventory.blocked && !problems.length && !inventory.unread.size;
  const incomplete = () => problems.map(problemText).join("; ") || `not loaded: ${[...inventory.unread].join(", ")}`;
  const assets = selectsPackage(office, "opencode") ? contributedAssets(registry => readEntries(native, registry)) : new Map<string, AssetPaths>();

  const gathered: Gathered = {
    selected: inventory.selected, unread: inventory.unread, inventory, packages, commands, problems, complete,
    blocked: inventory.blocked,
    names,
    committed: committed.folders,
    entries: <T>(registry: RegistryRef<T>) => {
      if (!complete) {
        throw new Error(`cannot read ${registry.id}: the packages' registrations are incomplete: ${incomplete()}`);
      }

      return readEntries(added, registry);
    },
    assets,
  };

  return gathered;
});

/** The committed folders the definitions declare, sorted, and a problem naming both packages for each folder two of them declare. */
function committedFolders(definitions: ReadonlyMap<string, Pick<PackageManifest, "committed">>) {
  const owners = new Map<string, string>();
  const problems: Array<GatherProblem> = [];

  for (const [name, { committed }] of definitions) {
    for (const folder of committed) {
      const first = owners.get(folder);

      if (first === undefined) {
        owners.set(folder, name);
      } else {
        problems.push({ packages: [first, name], named: true, message: `${folder} is declared committed by both package ${first} and package ${name}` });
      }
    }
  }

  return { folders: [...owners.keys()].sort(), problems };
}

/** A registry's entries, sharing the frozen values. */
export function readEntries<T>(entries: ReadonlyArray<Entry>, registry: RegistryRef<T>) {
  return entries.flatMap(entry => isClaim(entry, registry) ? [{ value: entry.value, owner: entry.owner, namespace: entry.namespace, settings: structuredClone(entry.settings), source: { ...entry.source }, folder: entry.folder, root: entry.root }] : []);
}

/** The objects an entry's value holds, itself included, or why the value isn't plain data. */
function entryData(value: unknown, objects = new Set<object>(), path = ""): Result.Result<Set<object>, string> {
  if (typeof value === "number" && !Number.isFinite(value)) {
    return Result.fail(`${path || "value"} must be finite`);
  }

  if (value === null || typeof value !== "object" || objects.has(value)) {
    return Result.succeed(objects);
  }
  const prototype: unknown = Object.getPrototypeOf(value);

  if (prototype !== null && prototype !== Object.prototype && prototype !== Array.prototype) {
    return Result.fail(`${path || "value"} must be a data object or array`);
  }
  objects.add(value);

  for (const property of Reflect.ownKeys(value)) {
    if (property === "length" && Array.isArray(value)) {
      continue;
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, property);
    const field = path ? `${path}.${String(property)}` : String(property);

    if (!descriptor || !Object.hasOwn(descriptor, "value")) {
      return Result.fail(`${field} must be a data property`);
    }

    if (!descriptor.enumerable || typeof property === "symbol") {
      return Result.fail(`${field} must be an enumerable string property`);
    }
    const inner = entryData(descriptor.value, objects, field);

    if (Result.isFailure(inner)) {
      return inner;
    }
  }

  return Result.succeed(objects);
}

/** Freezes plain data `value` through, or says why it isn't plain data. */
function frozen(value: unknown): Result.Result<void, string> {
  return Result.map(entryData(value), objects => {
    for (const object of objects) {
      Object.freeze(object);
    }
  });
}

/** What a package's own code (a registry's schema or key) returned, or what it threw, as text. */
function packageCode<A>(code: () => A): Result.Result<A, string> {
  try {
    return Result.succeed(code());
  } catch (error) {
    return Result.fail(message(error));
  }
}

type Candidate = { provider: RegistryHandle; entry: Entry };

/** Decodes a candidate's entry with its registry's schema and freezes the decoded value in its place; a failure names the entry. */
function validateEntry({ provider, entry }: Candidate): Result.Result<void, string> {
  // The schema checked the value its key reads.
  const handle: RegistryRef<unknown> = provider;
  const validated = Result.flatMap(frozen(entry.value), () => Result.flatMap(packageCode(() => decodeEntry(provider.schema, entry.value)), decoded => {
    if (!decoded.ok) {
      return Result.fail(decoded.error);
    }
    entry.value = decoded.value;

    return frozen(entry.value);
  }));

  if (Result.isSuccess(validated)) {
    return validated;
  }
  // An invalid entry may not have the fields its key needs.
  const key = Object.isFrozen(entry.value) ? Result.getOrUndefined(packageCode(() => handle.key?.(entry.value))) : undefined;

  return Result.fail(`${provider.id}${typeof key === "string" ? ` ${key}` : ""}: ${validated.failure}`);
}

/**
 * Validates each package's additions with their provider, once every setup has run, then checks each
 * registry's key. Each package's `secrets` field, from `declared`, adds
 * to the secrets registry as that package. A package's own addition to it is a provided secret,
 * named with its namespace and none of its settings' variables, from `variables`. A problem
 * names the package it belongs to; `rows` holds the entries of each package whose additions all passed.
 */
export function parseEntries(setUp: Array<SetUp>, declared: ReadonlyMap<string, PackageManifest["secrets"]> = new Map(), variables: ReadonlyMap<string, ReadonlyArray<string>> = new Map()) {
  const providers = new Map<string, RegistryHandle>();
  const problems: Array<GatherProblem> = [];
  const rows = new Map<string, Array<Entry>>();
  const prepared = new Map<string, Array<Candidate>>();

  for (const { registered } of setUp) {
    for (const [id, handle] of registered.registries) {
      providers.set(id, handle);
    }
  }

  const entries: Array<Entry> = [];

  for (const { name, namespace, settings, folder, root, source, registered } of setUp) {
    const own = registered.additions.map(({ id, value }): Result.Result<Candidate, string> => {
      const provider = providers.get(id);

      if (!provider) {
        return Result.fail(`no provider registered ${id}`);
      }

      if (id === secrets.id) {
        const refused = providedProblem(value, namespace, variables.get(name) ?? []);

        if (refused !== undefined) {
          return Result.fail(`${id}${refused}`);
        }
      }

      return Result.mapBoth(entryData(value), { onFailure: failure => `${id}: ${failure}`, onSuccess: () => ({ provider, entry: { id, value, owner: name, namespace, settings, folder, root, source } }) });
    });

    const provider = providers.get(secrets.id) ?? secrets;
    const fromField = Object.entries(declared.get(name) ?? {}).map(([key, secret]): Result.Result<Candidate, string> =>
      Result.succeed({ provider, entry: { id: secrets.id, value: { name: key, ...secret }, owner: name, namespace, settings, folder, root, source } }));
    const additions = Result.all([...own, ...fromField]);

    if (Result.isFailure(additions)) {
      problems.push({ packages: [name], message: additions.failure });
    } else {
      prepared.set(name, additions.success);
    }
  }

  for (const [name, additions] of prepared) {
    const own = Result.all(additions.map(candidate => Result.map(validateEntry(candidate), () => candidate.entry)));

    if (Result.isFailure(own)) {
      problems.push({ packages: [name], message: own.failure });
      continue;
    }

    entries.push(...own.success);
    rows.set(name, own.success);
  }

  problems.push(...keyProblems(entries, providers), ...officeOwnerProblems(entries, setUp));

  return { entries, problems, rows };
}

/** Why a package's own addition `value` to the secrets registry is refused, after the registry's id; none when it may add it. */
function providedProblem(value: unknown, namespace: string, variables: ReadonlyArray<string>): string | undefined {
  if (value === null || typeof value !== "object") {
    return undefined;
  }

  if (Object.hasOwn(value, "generate")) {
    return ": a generated secret comes only from a definition's secrets field";
  }
  const name = "name" in value ? value.name : undefined;

  if (typeof name !== "string") {
    return undefined;
  }

  if (!name.startsWith(packageVariablePrefix(namespace))) {
    return ` ${name}: must start with the package's namespace in capitals and _ for -, such as ${packageVariablePrefix(namespace)}`;
  }

  if (variables.includes(name)) {
    return ` ${name}: is also the variable of one of the package's settings`;
  }

  if ("service" in value && value.service === true && variables.includes(`${name}_FILE`)) {
    return ` ${name}: its file's variable, ${name}_FILE, is also the variable of one of the package's settings`;
  }
}

/**
 * The office's own secrets, the secrets package's `entries` setting, and those the `office` package
 * declares have one owner, `office`, and one store: a name both give is refused, naming both.
 */
function officeOwnerProblems(entries: Array<Entry>, setUp: Array<SetUp>): Array<GatherProblem> {
  const settings = setUp.find(item => item.name === secrets.id)?.settings.entries;
  const own = new Set(Array.isArray(settings) ? settings.flatMap(entry => entry !== null && typeof entry === "object" && !Array.isArray(entry) && typeof entry.name === "string" ? [entry.name] : []) : []);

  return readEntries(entries, secrets).filter(({ owner, value }) => owner === "office" && own.has(value.name)).map(({ value }) => ({
    packages: ["office", secrets.id], named: true,
    message: `secrets ${value.name} is declared both by package office and by the office's own entries (the secrets package's settings), which share one owner, office; rename or remove the entry`,
  }));
}

const isServerVariable = Schema.is(ServerVariable);

/**
 * Environment secrets, which `env: true` declares, become the managed OpenCode server's variables
 * from one file: each name must be one the server may take and not one `opencode.env_commands`
 * sets, and only one owner may declare it. The office's own entries are the secrets package's.
 */
function environmentProblems(entries: Array<Entry>, setUp: Array<SetUp>, office: Pick<Office, "opencode">): Array<GatherProblem> {
  const settings = Schema.decodeUnknownResult(SecretsSettings)(setUp.find(item => item.name === secrets.id)?.settings ?? {});
  const own = Result.isSuccess(settings) ? settings.success.entries.flatMap(entry => isEnvironment(entry) ? [{ owner: "office", name: entry.name, by: secrets.id }] : []) : [];
  const declared = [...readEntries(entries, secrets).flatMap(({ owner, value }) => isEnvironment(value) ? [{ owner, name: value.name, by: owner }] : []), ...own];
  const commands = Object.keys(office.opencode?.envCommands ?? {});
  const problems: Array<GatherProblem> = [];
  const first = new Map<string, (typeof declared)[number]>();

  for (const secret of declared) {
    const earlier = first.get(secret.name);

    if (!isServerVariable(secret.name)) {
      problems.push({ packages: [secret.by], message: `secrets ${secret.name}: env: true, but the managed OpenCode server reserves ${secret.name} for its startup` });
    } else if (commands.includes(secret.name)) {
      problems.push({ packages: [secret.by], message: `secrets ${secret.name}: env: true, but opencode.env_commands also sets ${secret.name}; remove one` });
    }

    if (earlier === undefined) {
      first.set(secret.name, secret);
    }
    // One owner's name twice is refused already, by its key or as the office's own.
    else if (earlier.owner !== secret.owner) {
      problems.push({ packages: [earlier.by, secret.by], named: true, message: `secrets ${secret.name} is declared env: true by both ${earlier.owner} and ${secret.owner}, which would set one server variable; rename one` });
    }
  }

  return problems;
}

const claimantName = (owner: string) => `package ${owner}`;

/** Two entries of one registry with the same key, each registry's `key` and `keyScope` deciding. */
function keyProblems(entries: Array<Entry>, providers: Map<string, RegistryHandle>): Array<GatherProblem> {
  const problems: Array<GatherProblem> = [];
  const claimed = new Map<string, string>();

  for (const { id, value, owner } of entries) {
    const provider: (RegistryRef<unknown> & { readonly keyScope?: "office" | "package" }) | undefined = providers.get(id) ?? (id === secrets.id ? secrets : undefined);

    if (!provider?.key) {
      continue;
    }
    let key: unknown;

    try {
      key = provider.key(value);
    } catch (error) {
      problems.push({ packages: [owner], message: `${id}: its key failed: ${message(error)}` });
      continue;
    }

    if (typeof key !== "string") {
      problems.push({ packages: [owner], message: `${id}: its key returned something other than text` });
      continue;
    }

    const at = JSON.stringify([id, provider.keyScope === "package" ? owner : null, key]);
    const first = claimed.get(at);
    const packages = [...new Set([first, owner])].filter((name): name is string => name !== undefined);

    if (first === undefined) {
      claimed.set(at, owner);
    } else if (first === owner) {
      problems.push({ packages, named: true, message: `${id} ${key} added twice by ${claimantName(owner)}` });
    } else {
      problems.push({ packages, named: true, message: `${id} ${key} claimed by both ${claimantName(first)} and ${claimantName(owner)}` });
    }
  }

  return problems;
}
