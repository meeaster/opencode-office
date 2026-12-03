import { join, relative } from "node:path";
import { Effect, FileSystem } from "effect";
import { redactUrl } from "../../../sdk/redact-url.ts";
import { packageRoot, pulledFolder } from "../../bound-paths.ts";
import type { PackageKind } from "../../bound-paths.ts";
import { OfficeError } from "../../office.ts";
import type { Office, PackageEntry } from "../../office.ts";
import { builtinPackages } from "../../tool.ts";
import { scope, sdkName } from "./manifest.ts";
import { readRecord } from "./records.ts";

const sdkReserved = `the name ${sdkName} is reserved for ${scope}${sdkName}; rename the package`;

/** The built-in packages every office has, without an entry in office.yaml. */
export const requiredPackages = ["tools", "mise-integration", "opencode", "office", "references", "seeds", "cron", "secrets"];

/** The names of the packages `office` selects: the required built-ins and each office.yaml entry, whether or not it resolves or loads. */
export function selectedNames(office: Pick<Office, "packages">): Set<string> {
  return new Set([...requiredPackages, ...office.packages.map(entry => entry.name)]);
}

/** A package the office has, with the source folder to read (possibly bound or staged). */
export type ResolvedPackage = { entry: PackageEntry; kind: PackageKind; dir: string };

/** Why a package isn't installed, or its plugin isn't linked. */
export type PackageProblem = { packages: Array<string>; message: string };

/** The packages an office has, and the entries of office.yaml that can't be one. */
export type ResolvedPackages = { packages: Array<ResolvedPackage>; problems: Array<PackageProblem> };

/** The folder of a built-in or remote package. */
export function pulledDir(office: Pick<Office, "dir">, name: string): string {
  return join(packageRoot(office.dir), name);
}

/** The folder of a package written in the office. */
function localDir(office: Pick<Office, "dir">, name: string): string {
  return join(office.dir, "packages", name);
}

const folders = Effect.fnUntraced(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;

  if (!(yield* fs.exists(dir))) {
    return [];
  }

  return (yield* fs.readDirectoryEntries(dir)).filter((entry) => entry.type === "Directory" && !entry.name.startsWith(".")).map((entry) => entry.name);
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));

/** The package folders in `.office/packages/`, declared or not. */
export const pulledFolders = Effect.fn("selection.pulledFolders")(function* (office: Office) {
  return yield* folders(join(office.dir, pulledFolder));
});

/** The package folders in `packages/`, declared or not; `node_modules/` holds sync's editor link. */
export const localFolders = Effect.fn("selection.localFolders")(function* (office: Office) {
  return (yield* folders(join(office.dir, "packages"))).filter((name) => name !== "node_modules");
});

/** Whether anything is at `path`, as existsSync answers: an error reading it reads as no. */
const exists = (path: string) => FileSystem.FileSystem.use(fs => fs.exists(path)).pipe(Effect.orElseSucceed(() => false));

const ownershipProblems = Effect.fnUntraced(function* (office: Pick<Office, "dir" | "packages">, builtins: Array<string>, only?: string, live = false) {
  const problems: Array<PackageProblem> = [];

  for (const name of selectedNames(office)) {
    if (only !== undefined && name !== only) {
      continue;
    }

    if (!builtins.includes(name)) {
      continue;
    }

    const entry = office.packages.find(item => item.name === name);
    const local = localDir(office, name);

    if (yield* exists(local)) {
      problems.push({ packages: [name], message: `built-in package ${name} conflicts with local ${relative(office.dir, local)}; rename one before syncing` });
    }

    if (entry?.source) {
      problems.push({ packages: [name], message: `built-in package ${name} conflicts with ${redactUrl(entry.source.repo)}@${entry.source.ref}:${entry.source.path}; rename one before syncing` });
    } else {
      const installed = yield* readRecord(pulledDir(office, name));

      if (installed && "repo" in installed) {
        problems.push({ packages: [name], message: `built-in package ${name} conflicts with installed ${redactUrl(installed.repo)}@${installed.ref}:${installed.path}; move the existing copy before syncing` });
      }

      // A live load leaves such a copy to fail its own source check.
      if (!live && requiredPackages.includes(name) && name !== "office" && !installed && (yield* exists(pulledDir(office, name)))) {
        problems.push({ packages: [name], message: `cannot establish ownership of ${pulledFolder}/${name}; restore its source record or move the existing copy before syncing` });
      }
    }
  }

  return problems;
});

export const requirePackageOwnership = Effect.fn("selection.requirePackageOwnership")(function* (office: Office) {
  const collisions = yield* ownershipProblems(office, yield* builtinPackages());

  if (collisions.length) {
    return yield* new OfficeError({ message: collisions.map(problem => problem.message).join("\n") });
  }
});

/**
 * The packages the office has: the required built-ins, then each entry of office.yaml, with its
 * kind. An entry without `repo` is built-in when the tool ships a package of its name, so those
 * names are reserved. A required built-in's entry configures it without installing it twice.
 * Ownership problems leave no packages, unless `live` (the gathering): then only the packages
 * they name are left out.
 */
export const resolvePackages = Effect.fn("selection.resolvePackages")(function* (office: Pick<Office, "dir" | "packages">, only?: string, live = false) {
  const builtins = yield* builtinPackages();
  const problems = yield* ownershipProblems(office, builtins, only, live);
  const excluded = new Set(problems.flatMap(problem => problem.packages));

  if (problems.length && !live) {
    return { packages: [], problems } satisfies ResolvedPackages;
  }

  const packages: Array<ResolvedPackage> = requiredPackages.flatMap((name) => (only !== undefined && name !== only) || excluded.has(name) ? [] : [{
    entry: office.packages.find((entry) => entry.name === name) ?? { name, settings: {}, source: undefined },
    kind: "built-in",
    dir: pulledDir(office, name),
  }]);

  for (const entry of office.packages) {
    const problem = (message: string) => problems.push({ packages: [entry.name], message });

    if ((only !== undefined && entry.name !== only) || requiredPackages.includes(entry.name) || excluded.has(entry.name)) {
      continue;
    }

    // Its link would take the SDK's place in the package set.
    if (entry.name === sdkName) {
      problem(sdkReserved);
      continue;
    }

    if (!builtins.includes(entry.name)) {
      packages.push({ entry, kind: entry.source === undefined ? "local" : "remote", dir: entry.source === undefined ? localDir(office, entry.name) : pulledDir(office, entry.name) });

      continue;
    }

    packages.push({ entry, kind: "built-in", dir: pulledDir(office, entry.name) });
  }

  return { packages, problems } satisfies ResolvedPackages;
});
