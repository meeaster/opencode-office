import { join } from "node:path";
import { Effect, FileSystem, Result, Schema } from "effect";
import { parse } from "yaml";
import { claimAssetProblems, destinationProblems } from "../../features/mise-integration/projection.ts";
import { validateAssets } from "../../features/opencode/assets.ts";
import { planUnmet } from "../../features/tools/host.ts";
import { publishedView, gatherPackages, problemLines } from "../../gather.ts";
import type { GatheredPackage, GatherProblem } from "../../gather.ts";
import { failure, isFailure } from "../../lib/change.ts";
import type { Change } from "../../lib/change.ts";
import { loadOffice, OfficeError } from "../../office.ts";
import type { Office } from "../../office.ts";
import { decode } from "../../parse.ts";
import { OfficeConfig } from "../../schema.ts";
import { parsePackageLock } from "../../lock-schema.ts";
import { lockFile } from "../../versions.ts";
import { validateReplacement } from "../definitions/inventory.ts";
import { bindReader } from "../installed/reader.ts";
import { installedRoot, installedSelection } from "../installed/paths.ts";
import { resolvePackages } from "../sources/selection.ts";
import { applyPackages, SyncStopped } from "./application.ts";
import { installPackages } from "./install.ts";
import { applicationLease } from "./lease.ts";
import { Admission } from "./protocol.ts";
import type { Outcome } from "./protocol.ts";

/** The problems admission finds beyond the gathering's: the files claims name, destinations across packages and every command name. */
const admissionProblems = Effect.fnUntraced(function* (office: Office, packages: Array<GatheredPackage>, names: Array<{ owners: Array<string>; message: string }>) {
  const problems: Array<GatherProblem> = [];

  for (const item of packages) {
    const owner = [item.entry.name];

    problems.push(...(yield* claimAssetProblems(item)).map(message => ({ packages: owner, message })));
  }

  const owners = new Set<string>();
  const destinations = yield* destinationProblems(office, packages, (...names) => { for (const name of names) {
    owners.add(name);
  } });

  if (destinations.length) {
    problems.push(...destinations.map(message => ({ packages: [...owners], named: true as const, message })));
  }
  problems.push(...names.map(problem => ({ packages: problem.owners, named: true as const, message: problem.message })));

  return problems;
});

/** Any failure, a defect included, is a FAILED line in the outcome. */
const anyFailure = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, unknown, R> => effect.pipe(Effect.catchDefect(defect => Effect.fail(defect)));

const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);

/**
 * The evaluator: admits the candidate the first process staged in `temporary`, publishes it and,
 * unless the update defers it, applies it; writes the outcome for the first process to read.
 */
export const evaluateAdmission = Effect.fn("publication.evaluateAdmission")(function* (temporary: string) {
  const fs = yield* FileSystem.FileSystem;
  // The first process wrote this file for this process, from an office.yaml it decoded.
  const input = yield* Schema.decodeEffect(Schema.fromJsonString(Admission))(yield* fs.readFileString(join(temporary, "input"))).pipe(
    Effect.mapError(error => new OfficeError({ message: `invalid package admission input: ${error.message}` })),
  );
  const { transaction, yaml } = input;
  const config = decode(OfficeConfig, parse(yaml, { stringKeys: true }));

  if (Result.isFailure(config)) {
    return yield* new OfficeError({ message: config.failure[0] });
  }
  const office = yield* loadOffice(transaction.dir, config.success);
  const packages = parsePackageLock(input.packages);

  if (Result.isFailure(packages)) {
    return yield* new OfficeError({ message: `invalid candidate ${lockFile}: ${packages.failure.join("; ")}` });
  }
  const locked = packages.success;
  const folder = transaction.folder;
  let published = false;
  let appliedSelection: string | undefined;
  let fullSync: boolean | undefined;
  let stopped: SyncStopped["step"] | undefined;
  let committed: Array<string> | undefined;
  let excluded: Array<string> | undefined;
  let rejectedOwners: Array<string> | undefined;
  const lines: Array<Change> = [];

  const refuse = (problems: Array<GatherProblem>, reason: string) => {
    lines.push(...problemLines(problems).map(line => failure(`FAILED ${line}`)));

    // The caller widens rejection to the other packages this update must hold back.
    if (input.tracked) {
      rejectedOwners = [...new Set(problems.flatMap(problem => problem.packages))];
    }

    return new OfficeError({ message: reason });
  };

  yield* anyFailure(Effect.scoped(Effect.gen(function* () {
    yield* bindReader(office.dir, folder);
    // This sync's fetch failures are already FAILED lines: they stay selected and unread.
    const gathered = yield* gatherPackages(office, { skip: new Set(input.rejected), machine: true });

    // Every copy, package.json, declared dependency and link is checked before the first import.
    if (gathered.blocked) {
      return yield* refuse(gathered.blocked, "no package was loaded and no package set was published; fix the packages above and sync again");
    }

    // Every package's settings are checked before any setup runs.
    if (gathered.inventory.invalidSettings.length) {
      return yield* refuse(gathered.inventory.invalidSettings, "no package was set up and no package set was published; fix the settings above and sync again");
    }

    for (const item of input.validate.length ? (yield* resolvePackages(office)).packages : []) {
      if (!input.validate.includes(item.entry.name)) {
        continue;
      }

      yield* anyFailure(validateReplacement(office, item)).pipe(
        Effect.catch(error => Effect.fail(refuse([{ packages: [item.entry.name], message: messageOf(error) }], "no package set was published"))),
      );
    }

    // A changed copy's OpenCode registrations must name files of its own before it is published,
    // even while another package is unread.
    for (const item of gathered.packages) {
      const paths = gathered.assets.get(item.entry.name);

      if (!input.validate.includes(item.entry.name) || paths === undefined) {
        continue;
      }

      yield* anyFailure(validateAssets(office.dir, item.dir, paths)).pipe(
        Effect.catch(error => Effect.fail(refuse([{ packages: [item.entry.name], message: `OpenCode registration: ${messageOf(error)}` }], "no package set was published"))),
      );
    }

    const problems = [...gathered.problems, ...yield* admissionProblems(office, gathered.packages, gathered.names)];

    if (problems.length) {
      return yield* refuse(problems, "no package set was published; fix or deselect the packages above and sync again");
    }

    const tools = yield* planUnmet(office, gathered.packages);

    if (tools.failures.length > 0) {
      lines.push(...tools.lines, ...tools.failures.map(text => failure(`FAILED ${text}`)));

      return yield* new OfficeError({ message: "no package set was published, and office.lock's shared tools are as they were" });
    }

    // Held through install and application, apply: false included.
    yield* applicationLease(office.dir);

    yield* installPackages(transaction, yaml, locked, tools.edit);
    lines.push(...tools.lines);
    published = true;

    if (input.apply) {
      // Lines a step returned before one failed are still reported.
      const applied: Array<Change> = [];

      excluded = yield* applyPackages(office, publishedView(office, gathered), applied, input.exclude, join(installedRoot(office.dir), "withdrawals")).pipe(
        Effect.ensuring(Effect.sync(() => lines.push(...applied))),
      );

      if (!gathered.unread.size) {
        committed = gathered.committed;

        if (!lines.some(isFailure)) {
          appliedSelection = yield* installedSelection(office.dir);
          fullSync = gathered.packages.some(item => item.manifest.fullSync !== undefined);
        }
      }

      if (applied.some(isFailure)) {
        lines.push("the new package set is installed; retry the incomplete application with office sync --packages");
      }
    }
  }))).pipe(Effect.catch(error => Effect.sync(() => {
    const text = messageOf(error);

    stopped = Schema.is(SyncStopped)(error) ? error.step : undefined;

    if (stopped === "hook") {
      lines.push(failure(`FAILED ${text}; the new package set is active and the rest of this sync did not run: fix the package, then run office sync again`));
    } else if (stopped === "plugins") {
      lines.push(failure(`FAILED plugin delivery: ${text}; the new package set is active, but no later plugin delivery ran; fix the problem and run office sync again`));
    } else {
      lines.push(failure(`FAILED ${text}; ${published ? "the new package set is installed; retry application with office sync --packages" : "run office sync again"}`));
    }
  })));

  yield* fs.writeFileString(join(temporary, "output"), JSON.stringify({ published, applied: appliedSelection, fullSync, stopped, committed, excluded, lines, rejected: rejectedOwners } satisfies Outcome));
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));
