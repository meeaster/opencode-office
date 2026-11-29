// The one gathering of what packages register: every selected package's definition is read and its
// settings checked; when every package's settings are valid, every setup runs, each followed by its
// integrations whose provider this selection selects (never decided from links); then every entry is
// validated against its registry and checked against the registry's key, and each package's machine
// entries become its claims. Commands, help, sync's admission and `office check` all gather this way,
// once per evaluated package set, and each decides what a problem means. Nothing is read from an
// earlier run, and nothing is saved for a later one.
import { Effect, Result } from "effect";

import type { Entries, RegistryRef, SettingValue } from "../sdk/index.ts";
import { references } from "../packages/references/repositories.ts";
import { type AssetPaths, contributedAssets } from "./features/opencode/assets.ts";
import { machineCollection, project, type ProjectedPackage, recipeSystem } from "./features/mise-integration/projection.ts";
import { toolProblems } from "./features/tools/admission.ts";
import type { AppliedReference } from "./features/references/applied-references.ts";
import { packageDeliveryDir } from "./bound-paths.ts";
import { declaredCommands, nameProblems, type NameProblem, type RegisteredCommand } from "./command-table.ts";
import type { Office } from "./office.ts";
import { plain, plainPromise } from "./lib/plain.ts";
import { type InstalledPackage, installedPackages, type InstalledPackages, problemLine } from "./loader/definitions/inventory.ts";
import { registerPackages, type RegisteredRegistry } from "./loader/definitions/registration.ts";
import { decodeEntry } from "./loader/definitions/settings.ts";
import type { PackageProblem } from "./loader/sources/selection.ts";
import type { PackageManifest } from "./loader/sources/manifest-schema.ts";

/** A loaded package with the claims from its setup, including its effective system recipe. */
export type GatheredPackage = ProjectedPackage;

/** A command a definition declares, with its package and that package's settings in this run (undefined when they are invalid). */
export type DeclaredCommand = { owner: string; command: RegisteredCommand; settings?: Record<string, SettingValue> };

/** A problem of the gathering: the packages it belongs to, and what it is. `named` messages already name their owners. */
export type GatherProblem = PackageProblem & { named?: true };

/** Who added an entry, as the loader knows it, never from the entry: the package, its namespace and settings in this run, the folder it loaded from and its delivery folder. */
type Contributor = { owner: string; namespace: string; settings: Record<string, SettingValue>; folder: string; root: string };

/** A validated entry: its registry, its frozen value, and who added it. */
export type Entry = Contributor & { id: string; value: unknown };

/** A package whose setup ran: its name, namespace and settings, the folder its definition loaded from, its delivery folder, and what it registered. */
export type SetUp = Awaited<ReturnType<typeof registerPackages>>[number];

export type Gathered = {
  /** Every package office.yaml selects, the required built-ins included, loaded or not. */
  selected: Set<string>;
  /** Selected and not read: what each of them registers is unknown. */
  unread: Set<string>;
  /** Every package that read, with its settings, whether or not its setup ran: for what needs definitions only. */
  inventory: InstalledPackages;
  /** The packages whose setup ran and whose entries parsed, each with its claims. */
  packages: GatheredPackage[];
  /** The commands the definitions declare, whether or not setup ran. */
  commands: DeclaredCommand[];
  /** Names that break the command naming rule; each consumer decides which matter. */
  names: NameProblem[];
  /** What failed to load, set up or parse, and keys claimed twice, each with its owners. */
  problems: GatherProblem[];
  /** The problems the check before loading found; with any, nothing loaded. */
  blocked?: PackageProblem[];
  /** The references, office.yaml's first, then each package's in the order they were set up. */
  references: AppliedReference[];
  /** No problem and nothing unread: only then do registries say what every package registered. */
  complete: boolean;
  /** The folders under .office/ the definitions declare committed, sorted, whether or not setup ran. */
  committed: string[];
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

    if (dir === item.dir) return item;

    return { ...item, dir };
  }

  return { ...gathered, packages: gathered.packages.map(published), inventory: { ...gathered.inventory, installed: gathered.inventory.installed.map(published) } };
}

/** One line for a gathering problem. */
export function problemText(problem: GatherProblem) {
  return problem.named ? problem.message : problemLine(problem);
}

/** One line per distinct problem, in order. */
export function problemLines(problems: readonly GatherProblem[]) {
  return [...new Set(problems.map(problemText))];
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/**
 * Gathers every package office.yaml selects. `skip` is for sync's admission only: the packages this
 * sync failed to fetch, which stay selected and unread and are not reported here. `machine` is for
 * what applies or checks the machine: a contributed recipe's bootstrap file is read for its
 * effective system setup, and a recipe whose file doesn't read is its package's problem.
 */
export const gatherPackages = Effect.fn("gather.gatherPackages")(function* (office: Office, { skip = new Set<string>(), machine = false }: { skip?: ReadonlySet<string>; machine?: boolean } = {}) {
  const inventory = yield* plain(() => installedPackages(office, skip, true));
  const problems: GatherProblem[] = inventory.problems.map(({ packages, message }) => ({ packages, message }));
  const settings = new Map(inventory.installed.map(item => [item.entry.name, item.settings]));
  const commands = [...inventory.definitions].flatMap(([owner, manifest]) => declaredCommands(manifest).map(command => ({ owner, command, settings: settings.get(owner) })));
  const committed = committedFolders(inventory.definitions);

  problems.push(...committed.problems);

  const setUp = yield* plainPromise(() => registerPackages(office, inventory, (name, error) => {
    problems.push({ packages: [name], message: message(error) });
  }));

  const parsed = parseEntries(office, setUp);
  const packages: GatheredPackage[] = [];

  problems.push(...parsed.problems);

  // Each package whose additions parsed gets its machine claims; any failure is that package's problem.
  for (const item of inventory.installed) {
    const rows = parsed.rows.get(item.entry.name);

    if (!rows) continue;

    const projected = yield* Effect.result(Effect.gen(function* () {
      const projection = yield* Effect.try({ try: () => project(item, rows.filter(row => machineCollection(row.id))), catch: message });

      if (machine && projection.claims.recipe) projection.system = yield* recipeSystem(item, projection.claims.recipe).pipe(Effect.mapError(message));

      return projection;
    }));

    if (Result.isSuccess(projected)) packages.push({ ...item, ...projected.success });
    else problems.push({ packages: [item.entry.name], message: projected.failure });
  }

  // Shared tools are checked across every package whose claims parsed, before anything uses them.
  problems.push(...yield* plain(() => toolProblems(office, packages)));

  const added = parsed.entries;
  const failed = new Set(problems.flatMap(problem => problem.packages));
  const native = added.filter(row => parsed.rows.has(row.owner) && !failed.has(row.owner));
  const complete = !inventory.blocked && !problems.length && !inventory.unread.size;
  const incomplete = () => problems.map(problemText).join("; ") || `not loaded: ${[...inventory.unread].join(", ")}`;
  const assets = yield* plain(() => contributedAssets(registry => readEntries(native, registry)));

  const gathered: Gathered = {
    selected: inventory.selected, unread: inventory.unread, inventory, packages, commands, problems, complete,
    blocked: inventory.blocked,
    names: nameProblems(commands),
    committed: committed.folders,
    references: readEntries(added, references).map(({ value, owner }) => ({ ...value, owner })),
    entries: <T>(registry: RegistryRef<T>) => {
      if (!complete) throw new Error(`cannot read ${registry.id}: the packages' registrations are incomplete: ${incomplete()}`);

      return readEntries(added, registry);
    },
    assets,
  };

  return gathered;
});

/** The committed folders the definitions declare, sorted, and a problem naming both packages for each folder two of them declare. */
function committedFolders(definitions: ReadonlyMap<string, Pick<PackageManifest, "committed">>) {
  const owners = new Map<string, string>();
  const problems: GatherProblem[] = [];

  for (const [name, { committed }] of definitions) {
    for (const folder of committed) {
      const first = owners.get(folder);

      if (first === undefined) owners.set(folder, name);
      else problems.push({ packages: [first, name], named: true, message: `${folder} is declared committed by both package ${first} and package ${name}` });
    }
  }

  return { folders: [...owners.keys()].sort(), problems };
}

/** A registry's entries, sharing the frozen values. */
export function readEntries<T>(entries: readonly Entry[], registry: RegistryRef<T>) {
  // SAFETY: the id selects entries validated by the provider, whose handle supplies their type.
  return entries.flatMap(({ id, value, owner, namespace, settings, folder, root }) => id === registry.id ? [{ value: value as T, owner, namespace, settings: structuredClone(settings), folder, root }] : []);
}

type EntryData = { objects: Set<object>; defined: number };

function entryData(value: unknown, data: EntryData = { objects: new Set(), defined: 0 }, path = ""): EntryData {
  if (typeof value === "number" && !Number.isFinite(value)) throw new Error(`${path || "value"} must be finite`);

  if (value === null || typeof value !== "object" || data.objects.has(value)) return data;
  const prototype = Object.getPrototypeOf(value);

  if (prototype !== null && prototype !== Object.prototype && prototype !== Array.prototype) throw new Error(`${path || "value"} must be a data object or array`);
  data.objects.add(value);

  for (const property of Reflect.ownKeys(value)) {
    if (property === "length" && Array.isArray(value)) continue;
    const descriptor = Object.getOwnPropertyDescriptor(value, property);
    const field = path ? `${path}.${String(property)}` : String(property);

    if (!descriptor || !Object.hasOwn(descriptor, "value")) throw new Error(`${field} must be a data property`);

    if (!descriptor.enumerable || typeof property === "symbol") throw new Error(`${field} must be an enumerable string property`);

    if (descriptor.value !== undefined) data.defined++;
    entryData(descriptor.value, data, field);
  }

  return data;
}

function freeze(value: unknown): void {
  for (const object of entryData(value).objects) Object.freeze(object);
}

type Candidate = { provider: RegisteredRegistry; entry: Entry; defined: number; schemaError?: string };

/** Ajv only fills undefined fields. Repeat until no entry gains a field, even through a shared object. */
function applyDefaults(candidates: Candidate[]): void {
  let changed: boolean;

  do {
    changed = false;

    for (const candidate of candidates) {
      const { provider, entry } = candidate;

      if (candidate.schemaError !== undefined || provider.kind !== "legacy") continue;

      try {
        provider.validate(entry.value);
        const { defined } = entryData(entry.value);

        if (defined !== candidate.defined) changed = true;
        candidate.defined = defined;
      } catch (error) {
        candidate.schemaError = message(error);
      }
    }
  } while (changed);
}

/** Checks a legacy entry in place, its defaults already applied: the first problem as `<path> <reason>`. */
function legacyProblem(validate: Extract<RegisteredRegistry, { kind: "legacy" }>["validate"], value: unknown): string | undefined {
  if (validate(value)) return;
  const issue = validate.errors?.[0];
  const path = issue?.instancePath.slice(1).replaceAll("/", ".").replaceAll("~1", "/").replaceAll("~0", "~");
  const field = issue?.params.additionalProperty ?? issue?.params.missingProperty;

  const reason = issue?.keyword === "additionalProperties" ? "is not declared"
    : issue?.keyword === "required" ? "is required"
    : issue?.message ?? "is invalid";

  return `${[path, field].filter(Boolean).join(".") || "value"} ${reason}`;
}

/** Validates and freezes a candidate's entry: a legacy one in place, an Effect one replaced by what its schema decodes. */
function validateEntry(candidate: Candidate): void {
  const { provider, entry, schemaError } = candidate;
  // Its schema checked the value its key and check read.
  const handle: RegistryRef<unknown> & { check?(entry: unknown): unknown } = provider.handle;

  try {
    if (schemaError !== undefined) throw new Error(schemaError);

    freeze(entry.value);

    if (provider.kind === "effect") {
      const decoded = decodeEntry(provider.handle.schema, entry.value);

      if (!decoded.ok) throw new Error(decoded.error);
      entry.value = decoded.value;
      freeze(entry.value);

      return;
    }

    const problem = legacyProblem(provider.validate, entry.value);

    if (problem !== undefined) throw new Error(problem);
    const result = handle.check?.(entry.value);

    if (result !== undefined) {
      void Promise.resolve(result).catch(() => undefined);
      throw new Error("check must be synchronous and return nothing");
    }
  } catch (error) {
    let key: string | undefined;

    try {
      const candidate = Object.isFrozen(entry.value) ? handle.key?.(entry.value) : undefined;

      if (typeof candidate === "string") key = candidate;
    } catch {
      // An invalid entry may not have the fields its key needs.
    }

    throw new Error(`${handle.id}${key === undefined ? "" : ` ${key}`}: ${message(error)}`);
  }
}

/**
 * Validates each package's additions with their provider, once every setup has run, then checks each
 * registry's key. The office's own references come first, owned by office.yaml, whose namespace is
 * `office.yaml` and whose settings are empty. A problem names the
 * package it belongs to; `rows` holds the entries of each package whose additions all passed.
 */
export function parseEntries(office: Pick<Office, "dir" | "references">, setUp: SetUp[]) {
  const providers = new Map<string, RegisteredRegistry>();
  const problems: GatherProblem[] = [];
  const rows = new Map<string, Entry[]>();
  const prepared = new Map<string, Candidate[]>();

  for (const { registered } of setUp) for (const [id, handle] of registered.registries) providers.set(id, handle);

  const entries: Entry[] = office.references.map(reference => {
    const value = structuredClone(reference);

    freeze(value);

    return { id: references.id, value, owner: "office.yaml", namespace: "office.yaml", settings: {}, folder: office.dir, root: office.dir };
  });

  for (const { name, namespace, settings, folder, root, registered } of setUp) {
    try {
      const additions = registered.additions.map(({ id, value }) => {
        const provider = providers.get(id);

        if (!provider) throw new Error(`no provider registered ${id}`);

        try {
          return { provider, entry: { id, value, owner: name, namespace, settings, folder, root }, defined: entryData(value).defined };
        } catch (error) {
          throw new Error(`${id}: ${message(error)}`);
        }
      });

      prepared.set(name, additions);
    } catch (error) {
      problems.push({ packages: [name], message: message(error) });
    }
  }

  applyDefaults([...prepared.values()].flat());

  for (const [name, additions] of prepared) {
    try {
      const own = additions.map(candidate => {
        validateEntry(candidate);

        return candidate.entry;
      });

      entries.push(...own);
      rows.set(name, own);
    } catch (error) {
      problems.push({ packages: [name], message: message(error) });
    }
  }

  problems.push(...keyProblems(entries, providers));

  return { entries, problems, rows };
}

/** Two entries of one registry with the same key, each registry's `key` and `keyScope` deciding. */
function keyProblems(entries: Entry[], providers: Map<string, RegisteredRegistry>): GatherProblem[] {
  const problems: GatherProblem[] = [];
  const claimed = new Map<string, string>();
  const claimant = (owner: string) => owner === "office.yaml" ? owner : `package ${owner}`;

  for (const { id, value, owner } of entries) {
    const provider: (RegistryRef<unknown> & { readonly keyScope?: "office" | "package" }) | undefined = providers.get(id)?.handle ?? (id === references.id ? references : undefined);

    if (!provider?.key) continue;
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
    const packages = [...new Set([first, owner])].filter((name): name is string => name !== undefined && name !== "office.yaml");

    if (first === undefined) claimed.set(at, owner);
    else if (first === owner) problems.push({ packages, named: true, message: `${id} ${key} added twice by ${claimant(owner)}` });
    else problems.push({ packages, named: true, message: `${id} ${key} claimed by both ${claimant(first)} and ${claimant(owner)}` });
  }

  return problems;
}
