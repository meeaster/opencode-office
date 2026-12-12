import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Result, Schema } from "effect";
import { parseAllDocuments } from "yaml";

import { canonicalJson } from "../../sdk/applied-settings.ts";
import { sha256 } from "../lib/hash.ts";
import { core, fullCommit, gitSource, lockName, platform, pluginOverrides, pnpmVersion, problem } from "./policy.ts";
import type { GitSource, Manifest, Policy } from "./policy.ts";

export const launcherProtocols: ReadonlyArray<number> = [1];
const Versions = Schema.Record(Schema.String, Schema.String);
const Dependency = Schema.Struct({ specifier: Schema.String, version: Schema.String });
const Package = Schema.Struct({
  resolution: Schema.Struct({
    type: Schema.optionalKey(Schema.String),
    commit: Schema.optionalKey(Schema.String),
    repo: Schema.optionalKey(Schema.String),
    path: Schema.optionalKey(Schema.String),
    tarball: Schema.optionalKey(Schema.String),
    integrity: Schema.optionalKey(Schema.String),
  }),
  version: Schema.optionalKey(Schema.String),
  peerDependencies: Schema.optionalKey(Versions),
});
const Lock = Schema.Struct({
  lockfileVersion: Schema.Literal("9.0"),
  overrides: pluginOverrides,
  patchedDependencies: Schema.optionalKey(Schema.Never),
  importers: Schema.Record(Schema.String, Schema.Struct({
    dependencies: Schema.optionalKey(Schema.Record(Schema.String, Dependency)),
    devDependencies: Schema.optionalKey(Schema.Record(Schema.String, Dependency)),
    configDependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
    packageManagerDependencies: Schema.optionalKey(Schema.Record(Schema.String, Dependency)),
  })),
  packages: Schema.Record(Schema.String, Package),
  snapshots: Schema.Record(Schema.String, Schema.Struct({ dependencies: Schema.optionalKey(Versions), optionalDependencies: Schema.optionalKey(Versions) })),
});
export type Lock = typeof Lock.Type;

export function parseLock(text: string) {
  return Result.gen(function* () {
    const invalid = problem(`Invalid ${lockName} or unsupported overrides/config dependencies`);
    if (/(?:https?|git):\/\/[^\s/]+@|ssh:\/\/(?!git@)[^\s/]+@/i.test(text)) {
      return yield* Result.fail(problem(`Credentials are not allowed in ${lockName}`));
    }
    const docs = yield* Result.try({
      try: () => parseAllDocuments(text).map(doc => {
        const value: unknown = doc.errors.length ? null : doc.toJS({ maxAliasCount: 0 });
        return Schema.decodeUnknownResult(Lock)(value);
      }),
      catch: () => invalid,
    });
    if (docs.length > 2 || !docs.length) {
      return yield* Result.fail(invalid);
    }
    const decode = (index: number) => docs[index].pipe(Result.mapError(() => invalid));
    if (docs.length === 2) {
      const bootstrap = yield* decode(0);
      const manager = bootstrap.importers["."]?.packageManagerDependencies;
      if (Object.keys(manager ?? {}).length !== 1 || manager?.pnpm?.version !== pnpmVersion || manager.pnpm.specifier !== pnpmVersion) {
        return yield* Result.fail(invalid);
      }
      if (Object.values(bootstrap.importers).some(item => Object.keys(item.configDependencies ?? {}).length)) {
        return yield* Result.fail(invalid);
      }
    }
    const lock = yield* decode(docs.length - 1);
    if (Object.values(lock.importers).some(item => item.configDependencies || item.packageManagerDependencies)) {
      return yield* Result.fail(invalid);
    }
    return lock;
  });
}

function verifyGit(source: GitSource, id: string, pkg: typeof Package.Type) {
  const locked = gitSource(id);
  const resolution = pkg.resolution;
  const github = /^https:\/\/github\.com\/([^/]+\/[^/]+)$/.exec(source.repo)?.[1]?.replace(/\.git$/, "");
  const prefix = `https://codeload.github.com/${github}/tar.gz/`;
  const tarball = github && resolution.tarball?.startsWith(prefix) ? resolution.tarball.slice(prefix.length) : undefined;
  const sha = tarball ?? resolution.commit;
  if (!sha || !fullCommit.test(sha) || (fullCommit.test(source.ref) && source.ref !== sha)) {
    return undefined;
  }
  if (tarball) {
    if (id !== resolution.tarball && (!locked || locked.repo.replace(/\.git$/, "") !== `https://github.com/${github}` || locked.ref !== sha)) {
      return undefined;
    }
  } else if (resolution.type !== "git" || resolution.repo !== source.repo || resolution.tarball || locked?.repo !== source.repo || locked.ref !== sha) {
    return undefined;
  }
  if ((locked?.path ?? "") !== source.path || (resolution.path ?? "") !== source.path) {
    return undefined;
  }
  return sha;
}

// pnpm 12's default Linux virtual store names; check the actual revision even if two commits share a version.
function storeName(key: string) {
  const clean = key.replaceAll(/[\\/:*?"<>|#]/g, "+").replaceAll(")(", "_").replaceAll("(", "_").replaceAll(")", "");
  return clean.length > 120 || /[A-Z]/.test(clean) ? `${clean.slice(0, 87)}_${sha256(key).slice(0, 32)}` : clean;
}

export type Target = { name: string; folder: string; version: string; peers: Readonly<Record<string, string>>; commit?: string; path?: string };
export type Graph = { targets: Map<string, Target>; coreRevision: string; graph: string };

export function graphOf(policy: Policy, lock: Lock) {
  return Result.gen(function* () {
    const targets = new Map<string, Target>();
    const deps = lock.importers["."]?.dependencies;
    if (!deps || Object.keys(deps).length !== Object.keys(policy.dependencies).length) {
      return yield* Result.fail(problem(`${lockName}: root dependencies differ; run office install --resolve`));
    }
    for (const [name, spec] of Object.entries(policy.dependencies)) {
      const dep = deps[name];
      if (dep?.specifier !== spec) {
        return yield* Result.fail(problem(`${name}: stale ${lockName}; run office install --resolve`));
      }
      const local = policy.locals.get(name);
      if (local) {
        if (dep.version !== `link:${local.path}` || !Object.hasOwn(lock.importers, local.path)) {
          return yield* Result.fail(problem(`${name}: wrong workspace link in ${lockName}`));
        }
        targets.set(name, { name, folder: join(policy.root, local.path), version: local.manifest.version ?? "0.0.0", peers: local.manifest.peerDependencies ?? {} });
        continue;
      }
      const id = dep.version.split("(")[0];
      const key = `${name}@${dep.version}`;
      const pkg = lock.packages[`${name}@${id}`];
      const snapshot = lock.snapshots[key];
      if (!pkg || !snapshot) {
        return yield* Result.fail(problem(`${name}: missing package resolution in ${lockName}`));
      }
      const folder = join(policy.root, "node_modules/.pnpm", storeName(key), "node_modules", name);
      const peers = pkg.peerDependencies ?? {};
      const source = policy.git.get(name);
      if (!source) {
        if (id !== spec || !pkg.resolution.integrity || pkg.resolution.repo || pkg.resolution.tarball || pkg.resolution.type) {
          return yield* Result.fail(problem(`${name}: expected exact registry resolution`));
        }
        targets.set(name, { name, folder, version: spec, peers });
        continue;
      }
      const commit = verifyGit(source, id, pkg);
      if (!commit || !pkg.version) {
        return yield* Result.fail(problem(`${name}: wrong Git origin, path, version or commit in ${lockName}`));
      }
      for (const peer of Object.keys(deps)) {
        const version = snapshot.dependencies?.[peer] ?? snapshot.optionalDependencies?.[peer];
        if (version !== undefined && (!peers[peer] || version !== deps[peer].version)) {
          return yield* Result.fail(problem(`${name}: private or mismatched ${peer} in ${lockName}`));
        }
      }
      targets.set(name, { name, folder, version: pkg.version, peers, commit, path: source.path });
    }
    const coreRevision = targets.get(core)?.commit;
    if (!coreRevision) {
      return yield* Result.fail(problem(`Missing ${core} revision`));
    }
    for (const target of targets.values()) {
      for (const [peer, range] of Object.entries(target.peers)) {
        const provided = targets.get(peer);
        if (provided && !Bun.semver.satisfies(provided.version, range)) {
          return yield* Result.fail(problem(`${target.name} ${target.commit ?? ""} requires ${peer} ${range}; project pins ${provided.version}. Edit root dependencies, then office install --resolve`));
        }
      }
    }
    const importers = Object.fromEntries(Object.entries(lock.importers).map(([name, importer]) => [
      name, [importer.dependencies, importer.devDependencies].map(group =>
        Object.fromEntries(Object.entries(group ?? {}).map(([key, dep]) => [key, dep.version]))),
    ]));
    const graph = sha256(canonicalJson([importers, lock.packages, lock.snapshots]));
    return { targets, coreRevision, graph };
  });
}

export function manifestProblem(target: Target, manifest: Manifest, graph: Graph) {
  const { name, commit } = target;
  if (name === core) {
    const protocol = manifest.officeLauncherProtocol;
    const remedy = `this launcher supports ${launcherProtocols.join(", ")}. Build target/office from ${commit} or run office update to a compatible release, then office install`;
    if (typeof protocol !== "number" || !Number.isInteger(protocol)) {
      return `Core ${commit}: missing or malformed officeLauncherProtocol; ${remedy}`;
    }
    if (!launcherProtocols.includes(protocol)) {
      return `Core ${commit} requires launcher protocol ${protocol}; ${remedy}`;
    }
  }
  if (manifest.name !== name || (manifest.version ?? "0.0.0") !== target.version || !Bun.semver.satisfies(target.version, "*")) {
    return `${name}: package name or version differs from ${lockName}`;
  }
  if (name === platform || name === "effect") {
    return undefined;
  }
  const peers = manifest.peerDependencies ?? {};
  if (!peers.effect || !peers[name === core ? platform : core]) {
    return `${name}: must peer on effect and ${name === core ? platform : core}`;
  }
  if (!isDeepStrictEqual(peers, target.peers)) {
    return `${name}: peer requirements differ from ${lockName}`;
  }
  for (const peer of graph.targets.keys()) {
    if (manifest.dependencies?.[peer] || manifest.optionalDependencies?.[peer]) {
      return `${name}: ${peer} must be a peer, not a private dependency`;
    }
  }
  return undefined;
}
