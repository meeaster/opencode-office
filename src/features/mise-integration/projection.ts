import { readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, relative } from "node:path";
import { Schema, Struct } from "effect";
import { mise, type Install, type Recipe, type Task } from "../../../packages/mise-integration/handles.ts";
import type { RegistryRef } from "../../../sdk/index.ts";
import { tools, type Provision, type Requirement as ToolRequirement } from "../../../packages/tools/handles.ts";
import type { Office } from "../../office.ts";
import type { InstalledPackage } from "../../loader/definitions/inventory.ts";
import { gateDefaultProblem, systemApplies, systemSection } from "./system.ts";
import { defaultOffSetting, SystemBlock } from "../../loader/sources/manifest-schema.ts";
import { decode, openDecodeOptions, type Parsed } from "../../parse.ts";
import { keysAre, looseStruct, SettingValue } from "../../schema.ts";

/** Whether a registry holds machine claims: tools, tasks, host installs or system recipes. */
export function machineCollection(id: string) {
  return [tools.requirements.id, tools.providers.id, mise.installs.id, mise.recipes.id, mise.tasks.id].includes(id);
}

/**
 * What a package claims on the machine in this run.
 */
export type MachineClaims = { required: ToolRequirement[]; provided: Provision[]; tasks: Task[]; install?: Install; recipe?: Recipe };

/** A package's claims and the effective system setup of its recipe. */
export type Projection = { claims: MachineClaims; system: SystemBlock | undefined };

/** An installed package with the machine claims from its parsed entries. */
export type ProjectedPackage = InstalledPackage & Projection;

function asset(item: InstalledPackage, file: string) {
  const path = join(item.dir, file);

  if (!statSync(path, { throwIfNoEntry: false })?.isFile() || relative(realpathSync(item.dir), realpathSync(path)).startsWith("..")) throw new Error(`${file} must be a file inside package ${item.entry.name}`);
}

/** A recipe without its ready paths, which its bootstrap file adds to; decoded with `openDecodeOptions`, which drop the recipe's name and ready paths. */
const RecipeBlock = SystemBlock.mapFields(Struct.omit(["ready"]));

/** `result`'s value, or an error naming each problem. */
function decoded<T>(result: Parsed<T>): T {
  if (!result.ok) throw new Error(result.errors.join("; "));

  return result.value;
}

type ClaimRow = { id: string; value: unknown };

/** Gathering already validated each value against its registry id. */
function isClaim<Value>(row: ClaimRow, registry: RegistryRef<Value>): row is { id: string; value: Value } {
  return row.id === registry.id;
}

/**
 * Project a package's machine entries without reading a file; throws naming what is wrong.
 * A recipe holds only the ready paths it names: `recipeSystem` adds its
 * bootstrap file's. The manifest is not changed.
 */
export function project(item: InstalledPackage, rows: readonly ClaimRow[]): Projection {
  const claims: MachineClaims = { required: [], provided: [], tasks: [] };
  const names = new Set<string>();
  let system: SystemBlock | undefined;

  for (const row of rows) {
    if (isClaim(row, tools.requirements)) claims.required.push(row.value);
    else if (isClaim(row, tools.providers)) claims.provided.push(row.value);
    else if (isClaim(row, mise.tasks) || isClaim(row, mise.installs)) {
      const task = row.value;

      if (names.has(task.name)) throw new Error(`duplicate task ${item.entry.name}:${task.name}`);
      names.add(task.name);

      if (isClaim(row, mise.installs)) {
        if (claims.install) throw new Error(`duplicate host install of ${item.entry.name}`);

        claims.install = row.value;
      } else claims.tasks.push(task);
    } else if (isClaim(row, mise.recipes)) {
      if (system) throw new Error(`duplicate system setup of ${item.entry.name}`);
      const recipe = row.value;

      system = { ...decoded(decode(RecipeBlock, recipe, openDecodeOptions)), ready: [...recipe.ready] };

      if (!defaultOffSetting(item.manifest.settings, system.setting)) throw new Error(`system recipe ${recipe.name}: its setting ${system.setting} must be declared type: boolean with default: false, so it defaults to off`);
      const problem = gateDefaultProblem(item.entry, item.settings, system.setting);

      if (problem) throw new Error(`system recipe ${recipe.name}: ${problem}`);
      claims.recipe = recipe;
    }
  }

  return { claims, system };
}

/**
 * A recipe's effective setup, for what applies or checks the machine: its ready
 * paths and each file its bootstrap file makes present. Reads that file; throws naming what is wrong.
 */
export function recipeSystem(item: InstalledPackage, { name, ...block }: Recipe): SystemBlock {
  asset(item, block.bootstrap);

  const files = readBootstrap(item, block.bootstrap).files ?? {};

  const present = Object.entries(files).flatMap(([path, spec]) =>
    spec.state === "absent" || spec.remove_empty || spec.os !== undefined ? [] : [effectivePath(path)]);

  try {
    return decoded(decode(SystemBlock, { ...block, ready: [...new Set([...block.ready, ...present])] }));
  } catch (error) {
    throw new Error(`system recipe ${name}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Sync's check of the files a package's claims name: each task's script and its recipe's scripts are files inside it. */
export function claimAssetProblems(item: ProjectedPackage): string[] {
  const files = [...item.claims.tasks, ...(item.claims.install ? [item.claims.install] : [])].map(task => task.script);

  if (item.claims.recipe) files.push(...[item.claims.recipe.prepare, item.claims.recipe.verify].filter(file => file !== undefined));

  return files.flatMap(file => {
    try {
      asset(item, file);

      return [];
    } catch (error) {
      return [error instanceof Error ? error.message : String(error)];
    }
  });
}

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

function effectivePath(path: string) {
  return resolve(path.startsWith("~/") ? join(process.env.HOME ?? homedir(), path.slice(2)) : path);
}

function readBootstrap(item: InstalledPackage, file: string) {
  const read = decode(Native, Bun.TOML.parse(readFileSync(join(item.dir, file), "utf8")));

  if (!read.ok) throw new Error(read.errors.join("; "));

  return read.value.bootstrap;
}

type PathClaim = { owner: string; directory: boolean; absent: boolean };

function allowsChild(parent: PathClaim, child: PathClaim) {
  return parent.directory && (!parent.absent || child.absent);
}

/** Install roots own their subtree; native directories manage the directory itself. */
export function destinationProblems(office: Office, items: ProjectedPackage[], conflict?: (...owners: string[]) => void): string[] {
  const owners = new Map<string, PathClaim>();
  const packages = new Map<string, { owner: string; spec: SettingValue }>();
  const problems: string[] = [];

  function claim(path: string, owner: string, directory = false, absent = false) {
    const key = effectivePath(path);
    const next = { owner, directory, absent };

    if (key === "/") problems.push(`package ${owner} cannot manage the filesystem root`);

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

    if (office.opencode.mode === "host" && item.claims.install) claim(item.claims.install.destination, owner);

    if (item.system && systemApplies(office, item)) {
      try {
        const section = systemSection(office, item);

        if (!section.ok) {
          problems.push(`package ${owner}: ${section.errors.join("; ")}; .office/mise/${owner}.toml is left as it was`);
          continue;
        }

        const recipe = readBootstrap(item, item.system.bootstrap);

        for (const [path, spec] of Object.entries(recipe.files ?? {})) claim(path, owner, false, spec.state === "absent");

        for (const [path, spec] of Object.entries(recipe.directories ?? {})) claim(path, owner, true, spec.state === "absent");

        for (const [name, spec] of Object.entries(recipe.packages ?? {})) {
          const previous = packages.get(name);

          if (previous && !Bun.deepEquals(previous.spec, spec)) problems.push(`${name} requested differently by package ${previous.owner} and package ${owner}`);
          packages.set(name, { owner, spec });
        }
      } catch (error) {
        problems.push(`package ${owner}: invalid native bootstrap ${item.system.bootstrap}: ${String(error)}`);
      }
    }
  }

  return problems;
}
