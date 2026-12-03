import { join, relative } from "node:path";
import { Effect, FileSystem, Result } from "effect";
import { boundUnavailable, definitionRoot, linkProblem } from "../../bound-paths.ts";
import { composeProblems, packageComposeFile, settingsEnv } from "../../features/compose/services.ts";
import { OfficeError } from "../../office.ts";
import type { Office } from "../../office.ts";
import { settingVariable } from "../sources/manifest-schema.ts";
import type { PackageManifest } from "../sources/manifest-schema.ts";
import type { SettingValue } from "../../schema.ts";
import { verifyCopy } from "../sources/copies.ts";
import { importEdges, readPackageJson, scope, sdkName } from "../sources/manifest.ts";
import type { PackageJson } from "../sources/manifest.ts";
import { resolvePackages, selectedNames } from "../sources/selection.ts";
import type { PackageProblem, ResolvedPackage } from "../sources/selection.ts";
import { readDefinition } from "./definition.ts";
import type { OptionalIntegration } from "./integrations.ts";
import { schemaSettings } from "./settings.ts";

export type InstalledPackage = ResolvedPackage & {
  manifest: PackageManifest;
  /** The settings with defaults applied, as runtimes read them from the office's applied settings snapshot. */
  settings: Record<string, SettingValue>;
  /** Its optional integrations, each with its module, whether or not its provider is selected. */
  integrations: ReadonlyArray<OptionalIntegration>;
};

/** Check the installed source before importing any code, unless the definition gate just did: then `checked` is the package.json it read. */
export const installedDefinition = Effect.fn("inventory.installedDefinition")(function* (office: Pick<Office, "dir">, resolved: ResolvedPackage, checked?: PackageJson) {
  const root = definitionRoot(office.dir, resolved);

  return yield* readDefinition(resolved.dir, resolved.entry.name, relative(office.dir, resolved.dir), checked ? { checked, root } : { verifyCopy: verifyCopy(resolved), root });
});

/** The pulled-in packages among `packages` that the set's sync `rejected`: they stay selected, get no link and don't load. */
function rejectedPackages(packages: Array<ResolvedPackage>, rejected: ReadonlySet<string>) {
  return packages.filter(pkg => pkg.kind !== "local" && rejected.has(pkg.entry.name));
}

/**
 * Every problem in `packages` found without importing anything: a pulled-in package not copied
 * yet, a copy that differs from its record, a package.json that can't be read, and a declared
 * dependency that office.yaml doesn't select (the required built-ins always are). A package in
 * `skip` isn't checked. Each problem names its package; messages don't repeat the name. `checked`
 * holds the package.json of each package without a problem.
 */
const selectionProblems = Effect.fnUntraced(function* (office: Pick<Office, "packages">, packages: Array<ResolvedPackage>, skip: ReadonlySet<string> = new Set()) {
  const fs = yield* FileSystem.FileSystem;
  const selected = selectedNames(office);
  const problems: Array<PackageProblem> = [];
  const checked = new Map<string, PackageJson>();

  for (const pkg of packages) {
    const { name } = pkg.entry;

    if (skip.has(name)) {
      continue;
    }
    const fail = (message: string) => problems.push({ packages: [name], message });

    if (pkg.kind !== "local") {
      if (!(yield* fs.exists(pkg.dir))) {
        fail("not synced yet; run office sync");
        continue;
      }

      const verified = yield* Effect.result(verifyCopy(pkg));

      if (Result.isFailure(verified)) {
        fail(verified.failure.message);
        continue;
      }
    }

    const json = yield* readPackageJson(pkg.dir, name, pkg.kind);

    if (Result.isFailure(json)) {
      for (const error of json.failure) {
        fail(error);
      }
      continue;
    }

    const before = problems.length;

    for (const dependency of json.success.dependencies) {
      if (dependency === sdkName) {
        fail(`lists ${scope}${sdkName} in office.dependencies; ${scope}${sdkName} is always available, so remove it`);
      } else if (!selected.has(dependency)) {
        fail(`depends on ${scope}${dependency}, which isn't selected; add it to office.yaml`);
      }
    }

    if (problems.length === before) {
      checked.set(name, json.success);
    }
  }

  return { problems, checked };
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));

/**
 * The check every reader of definitions runs before its first import: a package named `sdk`, the
 * packages the bound set's sync rejected, `selectionProblems`, and, in a process bound to a set, a
 * package the set has no link (or a wrong link) for. With any problem, the reader imports nothing.
 * A package in `skip` (admission's own rejections, already reported) isn't checked. `checked`
 * holds the package.json of each package that passed, for its import.
 */
const checkedGate = Effect.fn("inventory.definitionGate")(function* (office: Pick<Office, "dir" | "packages">, packages: Array<ResolvedPackage>, skip: ReadonlySet<string> = new Set()) {
  // Selection can stop at an ownership conflict before it reaches the reserved name.
  const reserved = office.packages.some(entry => entry.name === sdkName) ? (yield* resolvePackages(office, sdkName, true)).problems : [];
  const rejected = rejectedPackages(packages, boundUnavailable(office.dir)).filter(pkg => !skip.has(pkg.entry.name));
  const unchecked = new Set([...skip, ...rejected.map(pkg => pkg.entry.name)]);

  const links = (yield* Effect.forEach(packages, pkg => Effect.gen(function* () {
    const problem = unchecked.has(pkg.entry.name) ? undefined : yield* linkProblem(office.dir, pkg);

    return problem ? [{ packages: [pkg.entry.name], message: problem }] : [];
  }))).flat();

  const selection = yield* selectionProblems(office, packages, unchecked);

  return {
    problems: [
      ...reserved,
      ...rejected.map(pkg => ({ packages: [pkg.entry.name], message: "rejected by the last sync; run office sync" })),
      ...selection.problems,
      ...links,
    ],
    checked: selection.checked,
  };
});

/** `checkedGate`'s problems. */
export const definitionGate = (office: Pick<Office, "dir" | "packages">, packages: Array<ResolvedPackage>, skip?: ReadonlySet<string>) => checkedGate(office, packages, skip).pipe(Effect.map(gate => gate.problems));

/** One line for a package problem: `package <name>: <message>`. */
export function problemLine(problem: PackageProblem) {
  return `package ${problem.packages.join(", ")}: ${problem.message}`;
}

/**
 * The package's settings in office.yaml checked against its schema, with the schema's defaults
 * applied: one problem per invalid setting, each naming its path in office.yaml, or the problem
 * with the schema itself. A setting that reaches the package's compose file must hold no single
 * quote or line feed.
 */
const resolveSettings = Effect.fnUntraced(function* (resolved: ResolvedPackage, manifest: PackageManifest, file: string) {
  const { entry, dir } = resolved;
  const schema = schemaSettings(resolved, manifest, file);

  if (Result.isFailure(schema)) {
    return schema;
  }
  const settings = schema.success;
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

/**
 * A package that didn't read. `manifest` is its definition whenever that loaded, so its declared
 * commands can still be listed. `settings` holds the problems with its settings or their schema
 * (also in `errors`): with any, no package may be set up.
 */
type ReadFailure = { ok: false; errors: Array<string>; manifest?: PackageManifest; settings?: Array<string> };

/** Validate this office's current entry settings against the installed definition. */
const readPackage = Effect.fnUntraced(function* (office: Office, resolved: ResolvedPackage, checked?: PackageJson) {
  const read = yield* installedDefinition(office, resolved, checked);

  if (Result.isFailure(read)) {
    const failed: ReadFailure = { ok: false, errors: read.failure };

    return failed;
  }

  const { manifest, file, integrations } = read.success;
  const settings = yield* resolveSettings(resolved, manifest, file);

  if (Result.isFailure(settings)) {
    const failed: ReadFailure = { ok: false, errors: settings.failure, manifest, settings: settings.failure };

    return failed;
  }

  return { ok: true, value: { ...resolved, manifest, settings: settings.success, integrations } } satisfies { ok: true; value: InstalledPackage };
});

/**
 * What must pass before a candidate is imported: in the selection with the candidate in its
 * entry's place, the copy, package.json and declared dependencies of the candidate and of every
 * package it can import through them or through a selected optional provider, active or not. A staged candidate has no link in the package set yet.
 */
const candidateProblems = Effect.fnUntraced(function* (office: Pick<Office, "dir" | "packages">, candidate: ResolvedPackage) {
  const name = candidate.entry.name;
  const effective = { ...office, packages: office.packages.map(entry => entry.name === name ? candidate.entry : entry) };
  const peers = new Map((yield* resolvePackages(effective)).packages.map(peer => [peer.entry.name, peer]));
  const selected = selectedNames(effective);
  const reached = new Map<string, ResolvedPackage>();
  const queue = [candidate];

  for (const pkg of queue) {
    if (reached.has(pkg.entry.name)) {
      continue;
    }
    reached.set(pkg.entry.name, pkg);
    const json = yield* readPackageJson(pkg.dir, pkg.entry.name, pkg.kind);

    for (const dependency of Result.isSuccess(json) ? importEdges(json.success, selected) : []) {
      const peer = dependency === name ? undefined : peers.get(dependency);

      if (peer) {
        queue.push(peer);
      }
    }
  }

  return yield* selectionProblems(effective, [...reached.values()]);
});

/**
 * Sync's admission checks a changed copy against the consuming entry before any live path points
 * at its files: its selection, settings and compose file. Its setup runs
 * with every other package's, in the admission's gathering.
 */
export const validateReplacement = Effect.fn("inventory.validateReplacement")(function* (office: Office, resolved: ResolvedPackage) {
  const fs = yield* FileSystem.FileSystem;
  const { problems, checked } = yield* candidateProblems(office, resolved);

  if (problems.length) {
    return yield* new OfficeError({ message: problems.map(problemLine).join("; ") });
  }
  const read = yield* readPackage(office, resolved, checked.get(resolved.entry.name));

  if (!read.ok) {
    return yield* new OfficeError({ message: read.errors.join("; ") });
  }

  const item = read.value;
  const compose = join(item.dir, packageComposeFile);

  if (yield* fs.exists(compose)) {
    const problems = composeProblems(item.manifest.namespace, yield* fs.readFileString(compose));

    // readPackage has already checked that its settings can reach it.
    if (problems.length) {
      return yield* new OfficeError({ message: `${packageComposeFile}: ${problems.join("; ")}` });
    }
  }

  return item;
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));

/** Packages installed with valid settings, read from their definitions alone: no setup runs, so
 * nothing they register is known here (registration.ts handles that). The whole selection passes
 * `definitionGate` first (the `skip` packages, the ones sync failed to fetch, are left out); with
 * any problem, no definition is imported and `blocked` holds the problems. `live` (the gathering)
 * resolves the rest of the selection past an ownership problem, and that problem blocks it too:
 * another package could import the conflicting one's copy. */
export const installedPackages = Effect.fn("inventory.installedPackages")(function* (office: Office, skip: ReadonlySet<string> = new Set(), live = false) {
  const installed: Array<InstalledPackage> = [];
  const resolved = yield* resolvePackages(office, undefined, live);
  const problems = [...resolved.problems];
  const selected = selectedNames(office);
  const unread = new Set(selected);
  const { problems: gate, checked } = yield* checkedGate(office, resolved.packages, skip);
  // resolvePackages already names a package called sdk.
  const unknown = gate.filter(problem => !problems.some(known => known.message === problem.message));
  const blocked = live ? [...problems, ...unknown] : gate;

  if (blocked.length) {
    return { selected, installed, problems: [...problems, ...unknown], unread, blocked, invalidSettings: [], definitions: new Map<string, PackageManifest>() } satisfies InstalledPackages;
  }

  const invalidSettings: Array<PackageProblem> = [];
  const definitions = new Map<string, PackageManifest>();

  for (const item of resolved.packages) {
    if (skip.has(item.entry.name)) {
      continue;
    }
    const read = yield* readPackage(office, item, checked.get(item.entry.name));
    const manifest = read.ok ? read.value.manifest : read.manifest;

    if (manifest) {
      definitions.set(item.entry.name, manifest);
    }

    if (read.ok) {
      installed.push(read.value);
      unread.delete(item.entry.name);
    } else {
      problems.push(...read.errors.map((message) => ({ packages: [item.entry.name], message })));
      invalidSettings.push(...(read.settings ?? []).map((message) => ({ packages: [item.entry.name], message })));
    }
  }

  return { selected, installed, problems, unread, invalidSettings, definitions } satisfies InstalledPackages;
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));

export type InstalledPackages = {
  selected: Set<string>;
  installed: Array<InstalledPackage>;
  problems: Array<PackageProblem>;
  /** Selected but unresolved or unreadable: absence from `installed` cannot authorize cleanup. */
  unread: Set<string>;
  /** The problems `definitionGate` found; with any, no package loaded. */
  blocked?: Array<PackageProblem>;
  /** Settings in office.yaml that a package's schema refuses (also in `problems`); with any, no setup may run. */
  invalidSettings: Array<PackageProblem>;
  /** The definition of each package that loaded, read or not: its declared commands are claimed either way. */
  definitions: Map<string, PackageManifest>;
};
