import { join, resolve, relative } from "node:path";
import { Effect, FileSystem, Result, Schema, Struct } from "effect";
import { Toml } from "effect/encoding";
import { mise } from "../../../packages/mise-integration/handles.ts";
import type { Install, Recipe, Task } from "../../../packages/mise-integration/handles.ts";
import type { RegistryRef } from "../../../sdk/index.ts";
import { tools } from "../../../packages/tools/handles.ts";
import type { Provision, Requirement as ToolRequirement } from "../../../packages/tools/handles.ts";
import { OfficeError } from "../../office.ts";
import type { Office } from "../../office.ts";
import { machineFolders } from "../machine/paths.ts";
import { conflictMessage, packageVariables, variableConflicts } from "../machine/package-variables.ts";
import type { InstalledPackage } from "../../loader/definitions/inventory.ts";
import { systemApplies, systemSection } from "./system.ts";
import { defaultOffSetting, SystemBlock } from "../../loader/sources/manifest-schema.ts";
import { decode, openDecodeOptions } from "../../parse.ts";
import { keysAre, looseStruct, SettingValue } from "../../schema.ts";

/** Whether a registry holds machine claims: tools, tasks, host installs or system recipes. */
export function machineCollection(id: string) {
  return [tools.requirements.id, tools.providers.id, mise.installs.id, mise.recipes.id, mise.tasks.id].includes(id);
}

/**
 * What a package claims on the machine in this run.
 */
export type MachineClaims = { required: Array<ToolRequirement>; provided: Array<Provision>; tasks: Array<Task>; install?: Install; recipe?: Recipe };

/** A package's claims and the effective system setup of its recipe. */
export type Projection = { claims: MachineClaims; system: SystemBlock | undefined };

/** An installed package with the machine claims from its parsed entries. */
export type ProjectedPackage = InstalledPackage & Projection;

const asset = Effect.fnUntraced(function* (item: InstalledPackage, file: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = join(item.dir, file);

  const inside = yield* Effect.gen(function* () {
    if ((yield* fs.stat(path)).type !== "File") {
      return false;
    }

    return !relative(yield* fs.realPath(item.dir), yield* fs.realPath(path)).startsWith("..");
  }).pipe(Effect.orElseSucceed(() => false));

  if (!inside) {
    return yield* new OfficeError({ message: `${file} must be a file inside package ${item.entry.name}` });
  }
});

/** A recipe without its ready paths, which its bootstrap file adds to; decoded with `openDecodeOptions`, which drop the recipe's name and ready paths. */
const RecipeBlock = SystemBlock.mapFields(Struct.omit(["ready"]));

type ClaimRow = { id: string; value: unknown };

/** Gathering already validated each value against its registry id. */
function isClaim<Value>(row: ClaimRow, registry: RegistryRef<Value>): row is { id: string; value: Value } {
  return row.id === registry.id;
}

/**
 * Project a package's machine entries without reading a file, or say what is wrong.
 * A recipe holds only the ready paths it names: `recipeSystem` adds its
 * bootstrap file's. The manifest is not changed.
 */
export function project(item: InstalledPackage, rows: ReadonlyArray<ClaimRow>): Result.Result<Projection, string> {
  const claims: MachineClaims = { required: [], provided: [], tasks: [] };
  const names = new Set<string>();
  let system: SystemBlock | undefined;

  for (const row of rows) {
    if (isClaim(row, tools.requirements)) {
      claims.required.push(row.value);
    } else if (isClaim(row, tools.providers)) {
      claims.provided.push(row.value);
    } else if (isClaim(row, mise.tasks) || isClaim(row, mise.installs)) {
      const task = row.value;

      if (names.has(task.name)) {
        return Result.fail(`duplicate task ${item.entry.name}:${task.name}`);
      }
      names.add(task.name);

      if (isClaim(row, mise.installs)) {
        if (claims.install) {
          return Result.fail(`duplicate host install of ${item.entry.name}`);
        }

        claims.install = row.value;
      } else {
        claims.tasks.push(task);
      }
    } else if (isClaim(row, mise.recipes)) {
      if (system) {
        return Result.fail(`duplicate system setup of ${item.entry.name}`);
      }
      const recipe = row.value;
      const block = decode(RecipeBlock, recipe, openDecodeOptions);

      if (Result.isFailure(block)) {
        return Result.fail(block.failure.join("; "));
      }
      system = { ...block.success, ready: [...recipe.ready] };

      if (!defaultOffSetting(item.manifest.settings, system.setting)) {
        return Result.fail(`system recipe ${recipe.name}: its setting ${system.setting} must be declared type: boolean with default: false, so it defaults to off`);
      }
      claims.recipe = recipe;
    }
  }

  return Result.succeed({ claims, system });
}

/**
 * A recipe's effective setup, for what applies or checks the machine: its ready
 * paths and each file its bootstrap file makes present. Reads that file; fails naming what is wrong.
 */
export const recipeSystem = Effect.fn("mise.recipeSystem")(function* (item: InstalledPackage, { name, ...block }: Recipe) {
  yield* asset(item, block.bootstrap);

  const files = (yield* readBootstrap(item, block.bootstrap)).files ?? {};
  const folder = (yield* machineFolders).home;

  const present = Object.entries(files).flatMap(([path, spec]) =>
    spec.state === "absent" || spec.remove_empty || spec.os !== undefined ? [] : [effectivePath(path, folder)]);

  const system = decode(SystemBlock, { ...block, ready: [...new Set([...block.ready, ...present])] });

  if (Result.isFailure(system)) {
    return yield* new OfficeError({ message: `system recipe ${name}: ${system.failure.join("; ")}` });
  }

  return system.success;
});

/** Sync's check of the files a package's claims name: each task's script and its recipe's scripts are files inside it. */
export const claimAssetProblems = Effect.fn("mise.claimAssetProblems")(function* (item: ProjectedPackage) {
  const files = [...item.claims.tasks, ...(item.claims.install ? [item.claims.install] : [])].map(task => task.script);

  if (item.claims.recipe) {
    files.push(...[item.claims.recipe.prepare, item.claims.recipe.verify].filter(file => file !== undefined));
  }

  const problems: Array<string> = [];

  for (const file of files) {
    const checked = yield* Effect.result(asset(item, file));

    if (Result.isFailure(checked)) {
      problems.push(checked.failure.message);
    }
  }

  return problems;
});

// Inspect the resource fields that affect ownership and positive presence. The
// original TOML, including the rest of the resource's native options, is delivered.
const Resource = looseStruct({
  state: Schema.optionalKey(Schema.Literals(["absent", "present"])),
  remove_empty: Schema.optionalKey(Schema.Boolean),
  os: Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
});

const Resources = Schema.optionalKey(Schema.Record(Schema.String, Resource).check(keysAre(Schema.String.check(Schema.isPattern(/^(?:\/|~\/).+/)))));

const Native = Schema.Struct({ bootstrap: Schema.Struct({
  packages: Schema.optionalKey(Schema.Record(Schema.String, SettingValue)),
  files: Resources,
  directories: Resources,
}) });

function effectivePath(path: string, home: string) {
  return resolve(path.startsWith("~/") ? join(home, path.slice(2)) : path);
}

const readBootstrap = Effect.fnUntraced(function* (item: InstalledPackage, file: string) {
  const fs = yield* FileSystem.FileSystem;
  const text = yield* fs.readFileString(join(item.dir, file)).pipe(Effect.mapError(error => new OfficeError({ message: error.message })));
  const toml = Toml.parse(text);

  if (Result.isFailure(toml)) {
    return yield* new OfficeError({ message: toml.failure.message });
  }
  const read = decode(Native, toml.success);

  if (Result.isFailure(read)) {
    return yield* new OfficeError({ message: read.failure.join("; ") });
  }

  return read.success.bootstrap;
});

type PathClaim = { owner: string; directory: boolean; absent: boolean };

function allowsChild(parent: PathClaim, child: PathClaim) {
  return parent.directory && (!parent.absent || child.absent);
}

/**
 * What two packages both claim on the machine: install roots own their subtree, native directories
 * manage the directory itself, and a variable in the environment file has one setter.
 */
export const destinationProblems = Effect.fn("mise.destinationProblems")(function* (office: Office, items: Array<ProjectedPackage>, conflict?: (...owners: Array<string>) => void) {
  const owners = new Map<string, PathClaim>();
  const packages = new Map<string, { owner: string; spec: SettingValue }>();
  const problems: Array<string> = [];
  const folder = (yield* machineFolders).home;

  function claim(path: string, owner: string, directory = false, absent = false) {
    const key = effectivePath(path, folder);
    const next = { owner, directory, absent };

    if (key === "/") {
      problems.push(`package ${owner} cannot manage the filesystem root`);
    }

    for (const [other, first] of owners) {
      if (key === other || (key.startsWith(`${other}/`) && !allowsChild(first, next)) || (other.startsWith(`${key}/`) && !allowsChild(next, first))) {
        conflict?.(first.owner, owner);
        problems.push(`${path} claimed by both package ${first.owner} and package ${owner}`);
      }
    }

    owners.set(key, next);
  }

  for (const item of items) {
    const owner = item.entry.name;

    if (item.claims.install) {
      claim(item.claims.install.destination, owner);
    }

    if (item.system && (yield* systemApplies(office, item))) {
      const system = item.system;

      const read = yield* Effect.result(Effect.gen(function* () {
        const section = yield* systemSection(office, item);

        if (Result.isFailure(section)) {
          return Result.fail(section.failure);
        }

        return Result.succeed(yield* readBootstrap(item, system.bootstrap));
      }));

      if (Result.isFailure(read)) {
        problems.push(`package ${owner}: invalid native bootstrap ${system.bootstrap}: ${read.failure instanceof Error ? read.failure.message : String(read.failure)}`);
        continue;
      }

      if (Result.isFailure(read.success)) {
        problems.push(`package ${owner}: ${read.success.failure.join("; ")}; .office/mise/${owner}.toml is left as it was`);
        continue;
      }

      const recipe = read.success.success;

      for (const [path, spec] of Object.entries(recipe.files ?? {})) {
        claim(path, owner, false, spec.state === "absent");
      }

      for (const [path, spec] of Object.entries(recipe.directories ?? {})) {
        claim(path, owner, true, spec.state === "absent");
      }

      for (const [name, spec] of Object.entries(recipe.packages ?? {})) {
        const previous = packages.get(name);

        if (previous && !Bun.deepEquals(previous.spec, spec)) {
          problems.push(`${name} requested differently by package ${previous.owner} and package ${owner}`);
        }
        packages.set(name, { owner, spec });
      }
    }
  }

  const variables = yield* Effect.forEach(items, item => Effect.map(packageVariables(office, item), set => ({ name: item.entry.name, variables: set })));

  for (const found of variableConflicts(variables)) {
    conflict?.(...found.owners);
    problems.push(conflictMessage(found));
  }

  return problems;
});
