// Upgrade native version files and the releases selected in office.lock. Only explicit apply starts services.
import { isDeepStrictEqual } from "node:util";
import { dirname, join, relative } from "node:path";
import { Effect, FileSystem, Option, Predicate, Result } from "effect";
import { Command, Flag } from "effect/cli";

import { git } from "../git.ts";
import { entryPattern, toolPins } from "../features/mise-integration/mise-toml.ts";
import { lastLines, Mise } from "../features/tools/mise/mise.ts";
import { miseInstallCommand } from "../features/tools/firewall.ts";
import { pinnedMachineFiles } from "../features/mise-integration/delivery.ts";
import { machineFile } from "../machine-file.ts";

import { OfficeError } from "../office.ts";
import type { Office } from "../office.ts";
import { newestRelease, pinFor } from "../features/tools/releases.ts";
import { matchesPolicy, matchesSharedPolicy, runtimeBinding, runtimeOffice, sharedBinding, toolInputs, validArtifact } from "../runtime-policy.ts";
import type { ToolInputs } from "../runtime-policy.ts";
import { replayProject } from "../typed-publication/replay.ts";
import type { Stage } from "../report/index.ts";
import { pinnedTools } from "../schema.ts";
import type { PinnedTool } from "../schema.ts";
import { compareVersions, editLock, lockFile, readLock, readLockSection } from "../versions.ts";
import { admitTools } from "../features/tools/admission.ts";
import { attestation, firewalledMise } from "../features/tools/host.ts";
import { selectBoundTools } from "./bump.ts";
import { up } from "./compose.ts";
import { commandProject, OfficeFlag, VerboseFlag, withReporter } from "./invocation.ts";

/**
 * How old a release must be before the job takes it: a runtime's own age under `tools`, else the
 * office's `minimum_release_age`; a mise tool (`runtime` undefined) always takes the office's,
 * which is also what its package manager waits in the office's environment.
 */
export function ageFor(office: Office, runtime?: PinnedTool): string {
  return runtime === undefined ? office.tools.minimumReleaseAge : office.tools.runtimes[runtime].minimumReleaseAge;
}

/**
 * Who the job's commit is by, set for that commit only: the configured office identity,
 * else "office cron", so a job never fails for a missing identity.
 */
function committer(office: Office) {
  return { name: office.git?.name ?? "office cron", email: office.git?.email ?? "office-cron@localhost" };
}


// mise's versions, unlike release tags, carry ordered build numbers (java's temurin-17.0.10+7), so `+` and `-` split parts here.
function compareMiseVersions(left: string, right: string): number {
  const a = left.replace(/^v/, "").split(/[.+-]/);
  const b = right.replace(/^v/, "").split(/[.+-]/);

  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const [x = "0", y = "0"] = [a[index], b[index]];
    const order = /^\d+$/.test(x) && /^\d+$/.test(y) ? Number(x) - Number(y) : x.localeCompare(y);

    if (order !== 0) {
      return Math.sign(order);
    }
  }

  return 0;
}

/** A [tools] line with its version replaced, and everything else on it, a trailing comment too, as it was. */
export function withVersion(line: string, version: string): string {
  return line.replace(entryPattern, (_, indent: string, name: string, middle: string, _version: string, rest: string) => `${indent}${name}${middle}${version}${rest}`);
}

/** A file's text as it is, a byte order mark included, so a rewrite changes only what it edits. */
const readText = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;

  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(yield* fs.readFile(path));
});

/** Ask about the requests in this file, including machine pins shadowed in the active config. */
const upgradeFile = Effect.fnUntraced(function* (office: Office, path: string, stage: Stage, executable: string | undefined, held: ReadonlySet<string> = new Set()) {
  const fs = yield* FileSystem.FileSystem;
  const dir = dirname(path);
  const text = yield* readText(path);
  const lines = text.split("\n");
  const pins = toolPins(text).filter(pin => !held.has(pin.tool));
  const moves: Array<Move> = [];
  const failures: Array<string> = [];

  for (const pin of toolPins(text).filter(pin => held.has(pin.tool))) {
    yield* stage.note(`${relative(office.dir, path)} holds tool ${pin.tool} at ${pin.version}, which the packages require, so upgrade-tools leaves it as it is`);
  }

  if (!pins.length) {
    return { moves, failures };
  }

  if (executable === undefined) {
    return { moves, failures: ["no usable mise in office's host-tools or on PATH; run office setup --install-deps"] };
  }

  yield* stage.detail(`${relative(office.dir, path)}: checking ${pins.length} tool pins`);
  const age = ageFor(office);
  const service = yield* Mise;
  const batch = yield* service.outdated(executable, dir, pins.map(pin => `${pin.tool}@${pin.version}`), age).pipe(Effect.result);

  if (Result.isFailure(batch)) {
    const failure = batch.failure;

    return { moves, failures: [Predicate.isTagged(failure, "MiseFailed") ? `mise outdated: ${lastLines(failure)}` : failure.json ? `mise outdated: ${failure.issues[0]}` : "mise outdated returned invalid JSON"] };
  }

  failures.push(...batch.success.unchecked);

  const outdated = batch.success.rows;
  const renamed = new Set(Object.entries(outdated).flatMap(([key, row]) => pins.some(pin => pin.tool === key) ? [] : [row.requested]));

  for (const pin of pins) {
    const row = outdated[pin.tool];
    let latest = row?.latest;

    // mise keys aliases like "nodejs" by canonical name ("node"). Resolve ambiguous rows
    // through the original name rather than applying another tool's version.
    if (!row && renamed.has(pin.version)) {
      const resolved = yield* service.latest(executable, dir, pin.tool, age).pipe(Effect.result);

      if (Result.isFailure(resolved)) {
        failures.push(`${pin.tool}: ${lastLines(resolved.failure)}`);
        continue;
      }

      latest = resolved.success;
    }

    if (!latest || (row && row.requested !== pin.version) || compareMiseVersions(latest, pin.version) <= 0) {
      continue;
    }

    // An installed exact request resolves to itself. For an uninstalled candidate, ask
    // mise to distinguish an exact pin from a range rather than guessing its syntax.
    if (row?.current !== pin.version) {
      if (row !== undefined && row.current !== null) {
        continue;
      }

      const exact = yield* service.latest(executable, dir, `${pin.tool}@${pin.version}`).pipe(Effect.option);

      if (Option.getOrUndefined(exact) !== pin.version) {
        continue;
      }
    }

    yield* stage.detail(`Installing ${pin.tool} ${latest}`);
    const installed = yield* service.install(yield* miseInstallCommand(office, executable), dir, [`${pin.tool}@${latest}`]).pipe(Effect.result);

    if (Result.isFailure(installed)) {
      failures.push(`${pin.tool} ${pin.version} → ${latest}: install failed: ${lastLines(installed.failure)}`);
      continue;
    }

    lines[pin.index] = withVersion(lines[pin.index], latest);
    moves.push({ tool: pin.tool, from: pin.version, to: latest });
  }

  if (moves.length > 0) {
    yield* fs.writeFileString(path, lines.join("\n"));
  }

  return { moves, failures };
});

type Move = { tool: string; from: string; to: string };
type VersionBump = { moves: Array<Move>; failures: Array<string>; changed: Array<string> };

export const upgradeVersions = Effect.fn("upgrade.upgradeVersions")(function* (office: Office, stage: Stage, applied = false) {
  const none: VersionBump = { moves: [], failures: [], changed: [] };
  const before = yield* Effect.result(readLock(office.dir));

  if (Result.isFailure(before)) {
    return { ...none, failures: [before.failure.message] };
  }
  const lock = before.success;

  if (!lock) {
    return { ...none, failures: [`${lockFile} holds no runtime pins; run office pin`] };
  }

  const tracked: Array<PinnedTool> = [];
  const failures: Array<string> = [];

  for (const tool of pinnedTools) {
    if (!matchesPolicy(office, tool, lock[tool])) {
      if (applied) {
        yield* stage.warn(`Skipped ${tool}: ${lockFile} no longer matches the applied policy; finish office sync`);
      } else {
        failures.push(`${tool}: ${lockFile} does not match the runtime policy; run office pin`);
      }
    } else if (office.tools.runtimes[tool].version === undefined) {
      tracked.push(tool);
    }
  }

  const cache = join(office.state, "release-pages");

  yield* stage.detail("Checking tracked runtime releases");
  const candidates = yield* Effect.forEach(tracked, tool => Effect.gen(function* () {
    const { chosen } = yield* newestRelease(tool, ageFor(office, tool), cache);

    if (!chosen || compareVersions(chosen.version, lock[tool].version) <= 0) {
      return;
    }
    const artifact = yield* pinFor(tool, chosen.version, chosen.release);

    if (!validArtifact(tool, artifact)) {
      return yield* new OfficeError({ message: `${tool} ${chosen.version}: missing or invalid release digests` });
    }
    return { tool, pin: { ...artifact, policy: runtimeBinding(office, tool) } };
  }).pipe(Effect.result), { concurrency: 3 });

  const updates = candidates.flatMap((candidate, index) => {
    if (Result.isFailure(candidate)) {
      failures.push(`${tracked[index]}: skipped, its release lookup failed (${candidate.failure.message})`);
      return [];
    }
    return candidate.success ? [candidate.success] : [];
  });

  if (!updates.length) {
    return { ...none, failures };
  }

  const written = yield* Effect.result(editLock(office.dir, sections => Effect.gen(function* () {
    const moves: Array<Move> = [];
    const current = sections.runtime;

    for (const { tool, pin } of updates) {
      if (!current || !isDeepStrictEqual(current[tool], lock[tool])) {
        yield* stage.warn(`Skipped ${tool}: ${lockFile} changed during lookup; finish office sync`);
        continue;
      }
      moves.push({ tool, from: current[tool].version, to: pin.version });
      current[tool] = pin;
    }
    return moves;
  })));

  if (Result.isFailure(written)) {
    return { ...none, failures: [...failures, written.failure.message] };
  }

  return { moves: written.success, failures, changed: written.success.length ? [lockFile] : [] };
});

const bumpShared = Effect.fnUntraced(function* (office: Office, packages: ToolInputs, applied: boolean) {
  const locked = yield* readLockSection(office.dir, "tools");
  if (applied && (!locked.size || !matchesSharedPolicy(locked, sharedBinding(office, packages)))) {
    return { moves: [], failures: [], notes: [`Skipped shared tools: ${lockFile} no longer matches the applied tool demands; finish office sync`] };
  }
  const tools = yield* firewalledMise(office).pipe(Effect.catchTag("FirewallMissing", Effect.succeed));

  if (Predicate.isTagged(tools, "FirewallMissing")) {
    return { moves: [], failures: [`the packages' shared tools aren't bumped: ${tools.reason}`], notes: [] };
  }
  const selection = yield* selectBoundTools(office, packages, tools.inputs, applied);

  return { moves: selection.moves, failures: selection.failures, notes: [attestation(tools), ...selection.lines] };
});

const bumpedWhere = (move: { file: string }) => (move.file === "mise.toml" || move.file === lockFile ? "" : ` in ${move.file.endsWith("/mise.toml") ? dirname(move.file) : move.file}`);

export const upgradeTools = Effect.fn("upgrade.upgradeTools")(function* (office: Office, stage: Stage, { commit, packages, applied = false }: { commit: boolean; packages: ToolInputs; applied?: boolean }) {
  const fs = yield* FileSystem.FileSystem;
  // The office's own files only: never one inside a working repository or under references/. The
  // versions of the packages' tools are the office's too, with the same ages.
  const officeToml = join(office.dir, "mise.toml");
  const files = [...((yield* fs.exists(officeToml)) ? [officeToml] : []), ...(yield* pinnedMachineFiles(office))];
  const executable = yield* (yield* Mise).executable;

  const changed: Array<string> = [];
  const report: Array<Move & { file: string }> = [];
  const failures: Array<string> = [];
  let skipped = false;
  const skipDirty = Effect.fnUntraced(function* (paths: Array<string>) {
    if (!commit || (yield* git(["status", "--porcelain", "--", ...paths], office.dir)) === "") {
      return false;
    }

    yield* stage.warn(`Skipped ${paths.join(" and ")}: uncommitted changes`);
    skipped = true;

    return true;
  });

  const lockDirty = yield* skipDirty([lockFile]);
  const shared = applied ? yield* Effect.result(readLockSection(office.dir, "tools")) : undefined;
  const stale = shared && (Result.isFailure(shared) || !matchesSharedPolicy(shared.success, sharedBinding(office, packages)));
  const admission = !stale ? yield* admitTools(office, packages) : undefined;
  const held = new Set(Array.from(admission?.holds.values() ?? [], hold => hold.key));
  const ready = admission !== undefined && !admission.problems.length;

  if (stale) {
    skipped = true;
    yield* stage.warn(`Skipped shared tools and ${machineFile}: ${lockFile} no longer matches the applied tool demands; finish office sync`);
  } else if (admission?.problems.length) {
    failures.push(`${admission.problems.map(problem => problem.message).join("; ")}, so their shared tools aren't bumped and ${machineFile} is left as it is`);
  }

  for (const path of files) {
    const name = relative(office.dir, path);

    const project = dirname(path);
    const lock = join(project, "mise.lock");
    const paths = path === officeToml ? [name, relative(office.dir, lock)] : [name];

    if (yield* skipDirty(paths)) {
      continue;
    }

    if (!ready && name === machineFile) {
      continue;
    }

    const before = path === officeToml && (yield* fs.exists(lock)) ? { pins: yield* fs.readFile(path), lock: yield* fs.readFile(lock) } : undefined;
    const result = yield* upgradeFile(office, path, stage, executable, name === machineFile ? held : undefined);

    for (const failure of result.failures) {
      failures.push(`${name}: ${failure}`);
    }

    if (result.moves.length === 0 || executable === undefined) {
      continue;
    }

    // The lock file, when the office uses one, follows the pins of the mise.toml beside it. The
    // machine-wide files apply through the global conf.d, which no lock in the office covers.
    if (before) {
      const locked = yield* (yield* Mise).lock(executable, project).pipe(Effect.result);

      if (Result.isFailure(locked)) {
        yield* fs.writeFile(path, before.pins);
        yield* fs.writeFile(lock, before.lock);
        failures.push(`${name}: mise lock failed: ${lastLines(locked.failure)}`);
        continue;
      }

      changed.push(relative(office.dir, lock));
    }

    changed.push(name);
    report.push(...result.moves.map((move) => ({ ...move, file: name })));
  }

  if (!lockDirty) {
    const versions = yield* upgradeVersions(office, stage, applied);

    failures.push(...versions.failures);
    changed.push(...versions.changed);
    report.push(...versions.moves.map(move => ({ ...move, file: lockFile })));

    if (ready && admission.managed.length) {
      const desired = yield* bumpShared(office, packages, applied).pipe(
        Effect.catch(error => Effect.succeed({ moves: [], failures: [error.message], notes: [] })),
      );

      for (const note of desired.notes) {
        if (/^mise\s+WARN\b/.test(note)) {
          yield* stage.warn(note);
        } else {
          yield* stage.note(note);
        }
      }
      failures.push(...desired.failures);
      report.push(...desired.moves.map(move => ({ ...move, file: lockFile })));

      if (desired.moves.length && !changed.includes(lockFile)) {
        changed.push(lockFile);
      }
    }
  }

  if (commit && report.length > 0) {
    const subject = `chore: bump ${report.map((move) => `${move.tool} ${move.from} → ${move.to}${bumpedWhere(move)}`).join(", ")}`;
    const body = report.map((move) => `- ${move.file}: ${move.tool} ${move.from} → ${move.to}`).join("\n");

    const { name, email } = committer(office);

    yield* git(["-c", `user.name=${name}`, "-c", `user.email=${email}`, "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", subject, "-m", body, "--", ...changed], office.dir);
    yield* stage.note(subject);
  } else {
    for (const move of report) {
      yield* stage.note(`${move.file}: ${move.tool} ${move.from} → ${move.to}`);
    }
  }

  for (const failure of failures) {
    yield* stage.error(failure);
  }

  if (report.length === 0 && failures.length === 0) {
    yield* stage.done(skipped ? "No pins updated; some files were skipped" : "No updates needed");

    return;
  }

  if (failures.length > 0) {
    yield* stage.fail(`${failures.length} ${failures.length === 1 ? "upgrade failed" : "upgrades failed"}`);

    return yield* new OfficeError({ message: "Some tool pins could not be upgraded" });
  }

  yield* stage.done(`${report.length} ${report.length === 1 ? "pin" : "pins"} updated${commit ? " and committed" : "; changes left uncommitted"}`);
}, Effect.catchTag("PlatformError", (error) => Effect.fail(new OfficeError({ message: error.message }))));

export const upgradeToolsCommand = Command.make(
  "upgrade-tools",
  {
    commit: Flag.Boolean("commit").pipe(Flag.withoutNegation, Flag.withDescription("commit the changes"), Flag.withDefault(false)),
    apply: Flag.Boolean("apply").pipe(Flag.withoutNegation, Flag.withDescription("run up --upgrade afterwards, even when the pins were already current"), Flag.withDefault(false)),
  },
  ({ commit, apply }) => Effect.gen(function* () {
    const project = yield* commandProject;
    const office = yield* runtimeOffice(project.office);
    const packages = toolInputs(project.gather.packages);

    yield* withReporter("upgrade-tools", office, reporter => Effect.gen(function* () {
      yield* upgradeTools(office, yield* reporter.stage("Tool pins", { key: "tools" }), { commit, packages });

      if (apply) {
        const stage = yield* reporter.stage("Services", { key: "services" });
        const { office: applied, gather, record } = yield* replayProject(project.installation, "up");
        yield* stage.done((yield* up(applied, { upgrade: true, gathered: gather, appliedRecord: record })).summary);
      }

      yield* reporter.finish([]);
    }), { verbose: yield* VerboseFlag });
  }),
).pipe(
  Command.withDescription("upgrade tracked runtimes and shared tools in office.lock, and eligible native pins in mise.toml and machine.mise.toml"),
  Command.withGlobalFlags([OfficeFlag, VerboseFlag]),
);
