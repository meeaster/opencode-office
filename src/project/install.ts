import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Effect, FileSystem } from "effect";

import { checkoutLease, publicationLease } from "../checkout-lease.ts";
import { atomicWrite } from "../lib/atomic-write.ts";
import { sha256 } from "../lib/hash.ts";
import { say } from "../report/index.ts";
import { graphOf, parseLock } from "./graph.ts";
import type { Graph, Lock } from "./graph.ts";
import { bootstrap } from "./pnpm.ts";
import type { BootstrapTools } from "./pnpm.ts";
import { core, discoverProject, fullCommit, gitSource, lockName, problem, projectPolicy, validName } from "./policy.ts";
import type { Policy } from "./policy.ts";
import { readReceipt, receiptPath, recordInstallation } from "./receipt.ts";

export { launcherProtocols } from "./graph.ts";
export { discoverProject } from "./policy.ts";
export { verifyInstallation } from "./receipt.ts";
export type { Installation } from "./receipt.ts";
export type { BootstrapTools } from "./pnpm.ts";

type Operation = { kind: "resolve" | "frozen" } | { kind: "update"; names: ReadonlyArray<string> };

const unchanged = Effect.fnUntraced(function* (policy: Policy, dir: string, lock?: string) {
  const current = yield* projectPolicy(dir);
  if (!isDeepStrictEqual(policy.hashes, current.hashes) || current.lock !== lock) {
    return yield* problem(`Project policy or ${lockName} changed during installation; inspect the files and retry`);
  }
});

const resolveLock = Effect.fnUntraced(function* (policy: Policy, manager: Effect.Success<ReturnType<typeof bootstrap>>, names?: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "office-resolution-" });
  for (const [name, text] of policy.files) {
    const path = join(dir, name);
    yield* fs.makeDirectory(dirname(path), { recursive: true });
    yield* fs.writeFileString(path, text);
  }
  if (policy.lock) {
    yield* fs.writeFileString(join(dir, lockName), policy.lock);
  }
  yield* manager.checkPolicy(dir);
  if (names) {
    yield* manager.run(dir, "update", "--lockfile-only", ...names);
  } else {
    yield* manager.run(dir, "install", "--lockfile-only", "--no-frozen-lockfile");
  }
  const candidate = yield* projectPolicy(dir);
  if (!isDeepStrictEqual(candidate.hashes, policy.hashes)) {
    return yield* problem("pnpm modified project policy while resolving; refusing the candidate lock");
  }
  if (!candidate.lock) {
    return yield* problem(`pnpm did not produce ${lockName}`);
  }
  return candidate.lock;
});

const updateTargets = Effect.fnUntraced(function* (policy: Policy, names: ReadonlyArray<string>) {
  const receipt = yield* readReceipt(policy.root);
  if (!policy.lock || sha256(policy.lock) !== receipt.lock || !isDeepStrictEqual(receipt.hashes, policy.hashes)) {
    return yield* problem("Project policy or lock changed; run office install --resolve before updating");
  }
  const floating = [...policy.git].flatMap(([name, source]) => fullCommit.test(source.ref) ? [] : [name]);
  for (const name of names) {
    if (!floating.includes(name)) {
      return yield* problem(`${name} is not a floating root Git collection`);
    }
  }
  if (!floating.length) {
    return yield* problem("No floating Git collections to update");
  }
  return names.length ? [...new Set(names)] : floating;
});

function snapshotLabel(key: string) {
  const id = key.split("(")[0];
  const at = id.indexOf("@", 1);
  const name = id.slice(0, at);
  const version = id.slice(at + 1);
  if (at < 1 || !validName(name)) {
    return "(see lockfile)";
  }
  return /^[\w.+-]+$/.test(version) ? id : name;
}

const changes = Effect.fnUntraced(function* (policy: Policy, old: Lock | undefined, next: Lock, graph: Graph, names: ReadonlyArray<string>) {
  const previous = old?.importers["."]?.dependencies;
  for (const [name, source] of policy.git) {
    const before = previous?.[name];
    const after = graph.targets.get(name);
    if (!after?.commit) {
      return yield* problem(`${name}: missing commit`);
    }
    const oldId = before?.version.split("(")[0];
    const newId = next.importers["."].dependencies?.[name].version.split("(")[0];
    if (oldId === newId) {
      continue;
    }
    if (before?.specifier === policy.dependencies[name] && !names.includes(name)) {
      return yield* problem(`pnpm moved unrelated Git pin ${name}; refusing the candidate lock`);
    }
    const previousSha = oldId && (gitSource(oldId)?.ref ?? oldId.split("/").at(-1));
    if (previousSha && !fullCommit.test(previousSha)) {
      return yield* problem(`${name}: invalid previous Git commit`);
    }
    yield* say(`${name}${source.path}: ${previousSha ?? "new"} → ${after.commit}`);
    const priorPeers = old?.packages[`${name}@${oldId}`]?.peerDependencies;
    if (!isDeepStrictEqual(priorPeers, after.peers)) {
      yield* say(`${name} peers: ${JSON.stringify(after.peers)}`);
    }
  }
  if (old) {
    const removed = Object.keys(old.snapshots).filter(key => !Object.hasOwn(next.snapshots, key));
    const changed = Object.keys(next.snapshots).filter(key => !isDeepStrictEqual(old.snapshots[key], next.snapshots[key]));
    if (removed.length || changed.length) {
      yield* say(`Dependency snapshots: ${removed.length} removed, ${changed.length} added or changed; review ${lockName}`);
      for (const key of removed) {
        yield* say(`  - ${snapshotLabel(key)}`);
      }
      for (const key of changed) {
        yield* say(`  ${Object.hasOwn(old.snapshots, key) ? "~" : "+"} ${snapshotLabel(key)}`);
      }
    }
  }
});

const install = Effect.fnUntraced(function* (directory: string, operation: Operation, bootstrapping: { tools?: BootstrapTools; installDeps?: boolean }) {
  const root = yield* discoverProject(directory, true);
  const policy = yield* projectPolicy(root);
  if (!policy.lock && operation.kind !== "resolve") {
    return yield* problem(`${lockName} is required; restore it or run office install --resolve for a new project`);
  }
  const names = operation.kind === "update" ? yield* updateTargets(policy, operation.names) : undefined;
  const old = policy.lock ? yield* Effect.fromResult(parseLock(policy.lock)) : undefined;
  if (old && operation.kind === "update") {
    yield* Effect.fromResult(graphOf(policy, old));
  }
  const frozen = operation.kind === "frozen" && old ? yield* Effect.fromResult(graphOf(policy, old)) : undefined;
  const manager = yield* bootstrap(policy, bootstrapping);
  yield* manager.checkPolicy(root);
  const lock = operation.kind === "frozen" ? policy.lock : yield* resolveLock(policy, manager, names);
  if (!lock) {
    return yield* problem(`Missing ${lockName}`);
  }
  const next = lock === policy.lock && old ? old : yield* Effect.fromResult(parseLock(lock));
  const graph = frozen ?? (yield* Effect.fromResult(graphOf(policy, next)));
  if (lock !== policy.lock) {
    const previousCore = old?.importers["."]?.dependencies?.[core]?.version.split("(")[0];
    if (previousCore !== next.importers["."].dependencies?.[core]?.version.split("(")[0]) {
      yield* manager.checkCore(graph);
    }
    yield* changes(policy, old, next, graph, names ?? []);
  }

  yield* checkoutLease(root, publicationLease);
  yield* unchanged(policy, root, policy.lock);
  if (operation.kind === "update") {
    yield* readReceipt(root);
  }
  const fs = yield* FileSystem.FileSystem;
  yield* fs.remove(yield* receiptPath(root), { force: true });
  if (lock !== policy.lock) {
    yield* atomicWrite(join(root, lockName), lock, 0o644);
  }
  yield* manager.run(root, "install", "--frozen-lockfile");
  yield* manager.run(root, "peers", "check");
  yield* unchanged(policy, root, lock);
  const result = yield* recordInstallation(policy, graph, lock);
  if (operation.kind === "update" && lock !== policy.lock) {
    yield* say("Run office sync before applied jobs can use the new graph.");
  }
  return result;
}, Effect.scoped, Effect.catchTag("PlatformError", error => Effect.fail(problem(error.message))));

/**
 * Only explicit install/setup may establish authorization. Frozen unless resolution was requested.
 * `installDeps` lets it install a missing mise and Socket Firewall without asking.
 */
export const installProject = Effect.fn("project.install")((root: string, options: { tools?: BootstrapTools; installDeps?: boolean } & ({ resolve?: boolean; update?: never } | { update: ReadonlyArray<string>; resolve?: never }) = {}) =>
  install(root, options.update ? { kind: "update", names: options.update } : { kind: options.resolve ? "resolve" : "frozen" }, { tools: options.tools, installDeps: options.installDeps }));
