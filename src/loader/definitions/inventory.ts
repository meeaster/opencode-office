import type { PackageSource } from "../../../sdk/index.ts";
import { join } from "node:path";
import { Effect, FileSystem, Result } from "effect";
import { composeProblems, packageComposeFile, settingsEnv } from "../../features/compose/services.ts";
import { OfficeError } from "../../office.ts";
import { settingVariable } from "../sources/manifest-schema.ts";
import type { PackageManifest } from "../sources/manifest-schema.ts";
import type { SettingValue } from "../../schema.ts";
import type { PackageProblem, ResolvedPackage } from "../sources/selection.ts";
import type { Integration, OptionalIntegration } from "./integrations.ts";
import { loadDeclarations } from "./typed.ts";

export { sameEffect } from "./typed.ts";
export { effectDefinition } from "./effect-definition.ts";

export type InstalledPackage = ResolvedPackage & {
  source: PackageSource;
  manifest: PackageManifest;
  /** The settings with defaults applied, as runtimes read them from the office's applied settings snapshot. */
  settings: Record<string, SettingValue>;
  /** Its optional integrations, each with its module, whether or not its provider is selected. */
  integrations: ReadonlyArray<OptionalIntegration>;
  active: ReadonlyArray<Integration>;
};

/** One line for a package problem: `package <name>: <message>`. */
export function problemLine(problem: PackageProblem) {
  return `package ${problem.packages.join(", ")}: ${problem.message}`;
}

const checkSettings = Effect.fnUntraced(function* ({ entry, dir }: ResolvedPackage, manifest: PackageManifest, settings: Record<string, SettingValue>) {
  const path = `packages.${entry.name}.settings`;
  const errors = Object.keys(settings).flatMap(key => manifest.secrets[settingVariable(manifest.namespace, key)] ? [`${path}.${key}: conflicts with a package secret`] : []);

  if (errors.length) {
    return Result.fail(errors);
  }

  if (yield* (yield* FileSystem.FileSystem).exists(join(dir, packageComposeFile))) {
    const reaches = settingsEnv({ name: entry.name, namespace: manifest.namespace, dir, settings });

    if (Result.isFailure(reaches)) {
      return Result.fail([reaches.failure]);
    }
  }

  return Result.succeed(settings);
});

export type InstalledPackages = {
  selected: Set<string>;
  installed: Array<InstalledPackage>;
  problems: Array<PackageProblem>;
  /** Selected but unresolved or unreadable: absence from `installed` cannot authorize cleanup. */
  unread: Set<string>;
  /** The problems `definitionGate` found; with any, no package loaded. */
  blocked?: Array<PackageProblem>;
  /** Settings in office.ts that a package's schema refuses (also in `problems`); with any, no setup may run. */
  invalidSettings: Array<PackageProblem>;
  /** The definition of each package that loaded, read or not: its declared commands are claimed either way. */
  definitions: Map<string, PackageManifest>;
};

export const typedInventory = Effect.fn("inventory.typedInventory")(function* (...args: Parameters<typeof loadDeclarations>) {
  const fs = yield* FileSystem.FileSystem;
  const declarations = yield* loadDeclarations(...args);
  const installed = declarations.map(item => item.installed);
  const definitions = new Map<string, PackageManifest>();

  for (const item of installed) {
    const { entry, manifest, settings } = item;
    const checked = yield* checkSettings(item, manifest, settings);
    if (Result.isFailure(checked)) {
      return yield* new OfficeError({ message: checked.failure.join("; ") });
    }
    const file = join(item.dir, packageComposeFile);
    if (yield* fs.exists(file)) {
      const errors = composeProblems(manifest.namespace, yield* fs.readFileString(file));
      if (errors.length) {
        return yield* new OfficeError({ message: `${file}: ${errors.join("; ")}` });
      }
    }
    definitions.set(entry.name, manifest);
  }
  const inventory: InstalledPackages = {
    installed, definitions, selected: new Set(definitions.keys()), unread: new Set(), problems: [], invalidSettings: [],
  };
  return { inventory, access: declarations.flatMap(item => item.access), origins: declarations.map(item => item.origin) };
});
