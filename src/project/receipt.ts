import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Effect, FileSystem, Schema } from "effect";

import { machineFolders } from "../features/machine/paths.ts";
import { atomicWrite } from "../lib/atomic-write.ts";
import { sha256 } from "../lib/hash.ts";
import { graphOf, manifestProblem, parseLock } from "./graph.ts";
import type { Graph, Target } from "./graph.ts";
import { core, platform, problem, projectPolicy, readManifest, regularText, validName } from "./policy.ts";
import type { Policy } from "./policy.ts";

const digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const TargetRecord = Schema.Struct({
  name: Schema.String,
  folder: Schema.String,
  version: Schema.String,
  peers: Schema.Record(Schema.String, Schema.String),
  commit: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/))),
  path: Schema.optionalKey(Schema.String),
  manifest: digest,
});
const Receipt = Schema.Struct({
  format: Schema.Literal(1),
  root: Schema.String,
  minimumReleaseAgeHours: Schema.Int,
  hashes: Schema.Record(Schema.String, digest),
  lock: digest,
  installedLock: digest,
  graph: digest,
  coreRevision: Schema.String,
  targets: Schema.Array(TargetRecord),
});
type Receipt = typeof Receipt.Type;

function installation(receipt: Receipt) {
  return {
    root: receipt.root, minimumReleaseAgeHours: receipt.minimumReleaseAgeHours,
    graph: receipt.graph, coreRevision: receipt.coreRevision,
    collections: receipt.targets.filter(target => target.name !== "effect" && target.name !== platform),
  };
}
export type Installation = ReturnType<typeof installation>;

export const privateRecordPath = Effect.fn("project.privateRecordPath")(function* (root: string, kind: string) {
  return join((yield* machineFolders).xdg.STATE, "office", kind, `${sha256(root)}.json`);
});

export const receiptPath = Effect.fn("project.receiptPath")(function* (root: string) {
  const file = yield* privateRecordPath(root, "installations");
  if (root === "/" || file.startsWith(`${root}/`)) {
    return yield* problem("Installation authorization requires a private state folder outside the project");
  }
  return file;
});

export const readReceipt = Effect.fn("project.readReceipt")(function* (root: string) {
  const file = yield* receiptPath(root);
  const text = yield* regularText(file);
  const missing = problem(`No valid installation receipt for ${root}; run office install --office ${root}`);
  if (!text) {
    return yield* missing;
  }
  const receipt = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Receipt))(text).pipe(Effect.mapError(() => missing));
  const targets = new Map(receipt.targets.map(target => [target.name, target]));
  if (receipt.root !== root || targets.size !== receipt.targets.length || !targets.has(platform) || !targets.has("effect") || targets.get(core)?.commit !== receipt.coreRevision) {
    return yield* missing;
  }
  return receipt;
});

const storeLock = (root: string) => regularText(join(root, "node_modules/.pnpm/lock.yaml"));

const checkTarget = Effect.fnUntraced(function* (root: string, target: Target, graph: Graph, applied: boolean) {
  const fs = yield* FileSystem.FileSystem;
  const { name, folder } = target;
  if (!validName(name) || !folder.startsWith(`${root}/`) || (yield* fs.realPath(join(root, "node_modules", name))) !== folder) {
    return yield* problem(`${name}: installed target differs from the verified graph`);
  }
  const local = !target.commit && name !== "effect" && name !== platform;
  const text = yield* regularText(join(folder, "package.json"));
  if (!text) {
    return yield* problem(`Missing installed ${name}/package.json`);
  }
  if (!local || !applied) {
    const manifest = yield* Effect.fromResult(readManifest(text, name));
    const issue = manifestProblem(target, manifest, graph);
    if (issue) {
      return yield* problem(issue);
    }
  }
  for (const peer of new Set([...Object.keys(target.peers), "effect", platform, core])) {
    const expected = graph.targets.get(peer);
    if (peer === name || !expected || !validName(peer)) {
      continue;
    }
    let dir = folder;
    while (dir !== root && dirname(dir) !== dir) {
      const link = join(dir, "node_modules", peer);
      if (yield* fs.exists(link)) {
        if ((yield* fs.realPath(link)) !== expected.folder) {
          return yield* problem(`${name}: private ${peer} resolves to a different installation`);
        }
        break;
      }
      dir = dirname(dir);
    }
  }
  return { ...target, manifest: sha256(text) };
});

export const recordInstallation = Effect.fn("project.recordInstallation")(function* (policy: Policy, graph: Graph, lock: string) {
  const { root, hashes, minimumReleaseAgeHours } = policy;
  const installed = yield* storeLock(root);
  if (!installed) {
    return yield* problem("Missing pnpm virtual store lock");
  }
  const actual = yield* Effect.fromResult(graphOf(policy, yield* Effect.fromResult(parseLock(installed))));
  if (actual.graph !== graph.graph) {
    return yield* problem("Installed pnpm graph differs from the lock");
  }
  const targets = yield* Effect.forEach(graph.targets.values(), target => checkTarget(root, target, graph, false), { concurrency: 8 });
  const receipt: Receipt = {
    format: 1, root, minimumReleaseAgeHours, hashes, lock: sha256(lock), installedLock: sha256(installed),
    coreRevision: graph.coreRevision, graph: graph.graph, targets,
  };
  const file = yield* receiptPath(root);
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(dirname(file), { recursive: true, mode: 0o700 });
  yield* atomicWrite(file, JSON.stringify(receipt));
  return installation(receipt);
});

export const verifyInstallation = Effect.fn("project.verifyInstallation")(function* (directory: string, applied?: { graph: string }) {
  const root = yield* (yield* FileSystem.FileSystem).realPath(directory);
  const receipt = yield* readReceipt(root);
  if (applied) {
    if (receipt.graph !== applied.graph) {
      return yield* problem("Installed graph differs from the applied graph; run office sync");
    }
  } else {
    const policy = yield* projectPolicy(root).pipe(Effect.catchTag("OfficeError", error => Effect.fail(problem(`${error.message}; correct the policy and run office install`))));
    if (!policy.lock || receipt.lock !== sha256(policy.lock) || !isDeepStrictEqual(policy.hashes, receipt.hashes)) {
      return yield* problem("Project policy or lock changed; run office install");
    }
  }
  const installed = yield* storeLock(root);
  if (!installed || sha256(installed) !== receipt.installedLock) {
    return yield* problem("Installed pnpm lock changed; run office install");
  }
  const graph = { ...receipt, targets: new Map(receipt.targets.map(target => [target.name, target])) };
  yield* Effect.forEach(receipt.targets, target => Effect.gen(function* () {
    const actual = yield* checkTarget(root, target, graph, !!applied);
    if (actual.manifest !== target.manifest && (!applied || target.commit || target.name === "effect" || target.name === platform)) {
      return yield* problem(`Installed ${target.name} manifest changed`);
    }
  }), { concurrency: 8, discard: true }).pipe(Effect.mapError(error => problem(`${error.message}; run office install`)));
  return installation(receipt);
}, Effect.catchTag("PlatformError", error => Effect.fail(problem(`${error.message}; run office install`))));
