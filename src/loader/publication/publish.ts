import { basename, join } from "node:path";
import { Effect, FileSystem, Result } from "effect";
import { parse } from "yaml";
import { failure, isFailure } from "../../lib/change.ts";
import type { Change } from "../../lib/change.ts";
import { loadOffice, OfficeError } from "../../office.ts";
import type { Office } from "../../office.ts";
import { OfficeConfig } from "../../schema.ts";
import { decode, openDecodeOptions } from "../../parse.ts";
import { packageDeliveryDir } from "../../bound-paths.ts";
import { lockFile, lockSections, packageLockChanges, readLockSection, readLockText } from "../../versions.ts";
import { blockInstalledFallback, writePackageLinks, writeSdk } from "../installed/links.ts";
import { selectionText } from "../installed/reader.ts";
import { installedRoot, installedSelection } from "../installed/paths.ts";
import { readRecord, sourceDifferences } from "../sources/copies.ts";
import { importEdges, readPackageJson, sdkName } from "../sources/manifest.ts";
import { resolvePackages } from "../sources/selection.ts";
import type { ResolvedPackage } from "../sources/selection.ts";
import { evaluator, runEvaluator } from "../worker.ts";
import { candidatePackageLock } from "./candidate-lock.ts";
import { checkDestinations } from "./install.ts";
import { Outcome } from "./protocol.ts";
import type { Admission } from "./protocol.ts";
import { copyVerbatim, prepareSources } from "./stage.ts";

/**
 * Stages and publishes the selected packages. An update can edit office.yaml (`yaml`) and move
 * untracked Git packages to other commits (`commits`); either way office.lock's `packages:`
 * section is published with the package set.
 */
export const publishPackages = Effect.fn("publication.publishPackages")(function* (office: Office, exclude: boolean, update?: { yaml: (text: string) => Result.Result<string, string>; apply: boolean; names: Array<string>; commits?: ReadonlyMap<string, string> }) {
  const fs = yield* FileSystem.FileSystem;
  const lines: Array<Change> = [];
  const selection = yield* resolvePackages(office);

  if (selection.problems.length) {
    return asOutcome({ published: false, lines: selection.problems.map(p => failure(`FAILED ${p.message}`)) });
  }
  const previous = installedRoot(office.dir);
  const old = selection.packages.map(item => ({ ...item }));
  const coupled = (names: Array<string>) => update && update.names.length > 1 ? coupledFailures(names, update.names, [old, selection.packages]) : Effect.succeed(names);

  return yield* anyFailure(Effect.scoped(Effect.gen(function* () {
    yield* checkDestinations(office.dir);
    const original = utf8.decode(yield* fs.readFile(join(office.dir, "office.yaml")));
    const lock = yield* readLockText(office.dir);
    const reserved = lockSections(lock).packages;

    if (!reserved.ok) {
      return yield* reserved.error;
    }
    yield* fs.makeDirectory(join(previous, "tmp"), { recursive: true });
    const folder = yield* fs.makeTempDirectoryScoped({ directory: join(previous, "tmp"), prefix: "package-stage-" });
    const transaction = { dir: office.dir, folder, original, lock, installed: yield* installedSelection(office.dir) };
    const yaml = update ? update.yaml(transaction.original) : Result.succeed(transaction.original);

    if (Result.isFailure(yaml)) {
      return yield* new OfficeError({ message: yaml.failure });
    }
    const config = decode(OfficeConfig, parse(yaml.success, { stringKeys: true }));

    if (Result.isFailure(config)) {
      return yield* new OfficeError({ message: config.failure[0] });
    }
    const desired = yield* loadOffice(office.dir, config.success);

    if (!Bun.deepEquals(desired, office)) {
      return yield* new OfficeError({ message: "office.yaml changed while resolving packages; retry" });
    }
    const locked = reserved.value;
    const { validate, rejected } = yield* prepareSources(office, selection, folder, previous, locked, update?.commits ?? new Map(), lines);

    if (update && rejected.length) {
      return asOutcome({ published: false, lines, rejected: yield* coupled(rejected) });
    }
    const packages = yield* candidatePackageLock(selection.packages, join(folder, "packages"), rejected, locked);

    const { compiled } = yield* evaluator;
    const evaluation = yield* Effect.forEach(selection.packages, item => Effect.gen(function* () {
      if (compiled || item.kind !== "local" || !(yield* fs.exists(item.dir))) {
        return item;
      }
      const dir = join(transaction.folder, "local", item.entry.name);

      // Source Bun follows symlinks to load pnpm's dependencies. Give local modules a real
      // path under the candidate so their imports also use the candidate's node_modules.
      yield* copyVerbatim(item.dir, dir, path => ![".git", "node_modules"].includes(basename(path)));

      return { ...item, dir };
    }));

    yield* writePackageLinks(folder, evaluation, rejected);
    yield* writeSdk(folder);
    yield* blockInstalledFallback(folder, previous, rejected);
    const delivery = join(folder, "installed-links");
    const installed = selection.packages.map(item => ({ ...item, dir: packageDeliveryDir(office.dir, item) }));

    yield* writePackageLinks(delivery, installed, rejected, previous);
    yield* writeSdk(delivery);
    yield* fs.writeFileString(join(folder, "unavailable.json"), JSON.stringify(rejected));
    yield* fs.writeFileString(join(folder, "selection.json"), selectionText(office));
    const request: Admission = { transaction, yaml: yaml.success, packages: Object.fromEntries(packages), validate, rejected, exclude, tracked: !!update, apply: update?.apply ?? true };
    yield* fs.writeFileString(join(folder, "input"), JSON.stringify(request));
    const code = yield* runEvaluator(["--package-admission", folder]);

    if (code !== 0) {
      return yield* new OfficeError({ message: `package evaluator exited ${code}` });
    }
    const outcome = decode(Outcome, JSON.parse(yield* fs.readFileString(join(folder, "output"))), openDecodeOptions);

    if (Result.isFailure(outcome)) {
      return yield* new OfficeError({ message: outcome.failure[0] });
    }
    const result = outcome.success;
    lines.push(...result.lines);

    if (result.published) {
      lines.push(...packageLockChanges(locked, packages));
    }

    return asOutcome({ ...result, rejected: result.rejected && (yield* coupled(result.rejected)), lines: result.published ? lines : lines.filter(isFailure) });
  }))).pipe(Effect.catch(error => Effect.succeed(asOutcome({ published: false, lines: [failure(`FAILED ${error instanceof Error ? error.message : String(error)}; run office sync again`)] }))));
});

const asOutcome = (value: Outcome): Outcome => value;

/** Any failure, a defect included, is the publication's FAILED line. */
const anyFailure = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, unknown, R> => effect.pipe(Effect.catchDefect(defect => Effect.fail(defect)));

// office.yaml's bytes as they are, a leading BOM included, since an update writes them back edited.
const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });

/**
 * Each Git package whose office.lock entry is missing, doesn't match office.yaml's repo, path and
 * ref, or names another commit than its installed copy records, and each entry for a package no
 * longer selected; office sync fixes each. An ownership conflict leaves out only the packages it
 * names, which check reports on its own; no definition is read.
 */
export const packageLockProblems = Effect.fn("publication.packageLockProblems")(function* (office: Office) {
  const read = yield* Effect.result(anyFailure(readLockSection(office.dir, "packages")).pipe(Effect.mapError(error => error instanceof Error ? error.message : String(error))));

  if (Result.isFailure(read)) {
    return [read.failure];
  }
  const lock = read.success;
  const remote = (yield* resolvePackages(office, undefined, true)).packages.filter(({ kind, entry }) => kind === "remote" && entry.source !== undefined);
  // A Git entry a conflict leaves out is still selected: its lock entry isn't stale.
  const selected = new Set(office.packages.flatMap(({ name, source }) => source ? [name] : []));
  const stale = [...lock.keys()].sort().filter((name) => !selected.has(name)).map((name) => `${lockFile} locks package ${name}, which office.yaml no longer selects from a Git repository (office sync removes the entry)`);
  const problems = [...stale];

  for (const { entry, dir } of remote) {
    if (entry.source === undefined) {
      continue;
    }
    const locked = lock.get(entry.name);
    const { ref } = entry.source;

    if (locked === undefined) {
      problems.push(`${lockFile} has no entry for package ${entry.name} (office sync locks its commit)`);
      continue;
    }

    const differences = sourceDifferences(locked, entry.source);

    if (differences.length) {
      const differs = differences.map(field => field === "ref" ? `ref (${locked.ref}, office.yaml ${ref})` : field).join(", ");

      problems.push(`${lockFile} doesn't match office.yaml for package ${entry.name}: ${differs} (office sync resolves it again and rewrites the entry)`);
      continue;
    }

    const record = yield* readRecord(dir);

    if (record && "repo" in record && !sourceDifferences(record, entry.source).length && record.commit.toLowerCase() !== locked.commit) {
      problems.push(`package ${entry.name} is installed at ${record.commit.slice(0, 12)}, but ${lockFile} locks ${locked.commit.slice(0, 12)} (office sync installs the locked commit)`);
    }
  }

  return problems;
});

/**
 * Each present package's import edges in this view: its declared office dependencies and its
 * optional providers the view selects, whether or not their copies are present. Fails when a
 * package.json can't be read.
 */
const declaredDependencies = Effect.fnUntraced(function* (packages: Array<ResolvedPackage>) {
  const fs = yield* FileSystem.FileSystem;
  const graph = new Map<string, Set<string>>();
  const selected = new Set(packages.map(pkg => pkg.entry.name));

  for (const pkg of packages) {
    if (!(yield* fs.exists(pkg.dir))) {
      continue;
    }
    const read = yield* readPackageJson(pkg.dir, pkg.entry.name);

    if (Result.isFailure(read)) {
      return yield* new OfficeError({ message: read.failure.join("; ") });
    }
    // @office/sdk is no package, so it couples nothing.
    graph.set(pkg.entry.name, new Set(importEdges(read.success, selected).filter(name => name !== sdkName)));
  }

  return graph;
});

/**
 * Which of the `pending` packages an update must hold back, given those `rejected`: each that
 * depends on a rejected one, or that a rejected one depends on, in either view's import edges
 * (selected optional providers included). An unreadable package.json is not evidence of independence: all are held back.
 */
const coupledFailures = (rejected: Array<string>, pending: Array<string>, views: Array<Array<ResolvedPackage>>) => anyFailure(Effect.gen(function* () {
  const graphs = yield* Effect.forEach(views, view => declaredDependencies(view));
  const failed = new Set(rejected.filter(name => pending.includes(name)));

  const reachable = (from: string) => {
    const seen = new Set([from]);

    for (const name of seen) {
      for (const graph of graphs) {
        for (const dependency of graph.get(name) ?? []) {
          seen.add(dependency);
        }
      }
    }

    return seen;
  };

  const paths = new Map(pending.map(name => [name, reachable(name)]));

  for (const name of failed) {
    for (const [peer, imports] of paths) {
      if (imports.has(name) || paths.get(name)?.has(peer)) {
        failed.add(peer);
      }
    }
  }

  return [...failed];
})).pipe(Effect.orElseSucceed(() => pending));
