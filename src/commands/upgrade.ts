// `office upgrade-tools`: bumps each exact pin in the office's own mise.toml, its machine-wide
// mise file (machine.toml), and the runtimes' versions in office.yaml, to the newest release at
// least the office's minimum release age old (`minimum_release_age`, or a runtime's own), and
// with --commit commits the changed files alone under the office's git identity (office.yaml's `git`), else
// "office cron". mise.toml pins are looked up and installed through mise, at the age the office's
// environment gives package managers too, so an install never asks for a release they refuse; the
// runtimes' versions on GitHub (and Executor's image on its registry), and only
// recorded: `office up --upgrade` applies them. With --commit, dirty files are left for the
// user. A failed install or lookup keeps the old pin. Never pushes.
//
// The packages' shared tools (`@office/tools`) are the office's own: their
// entries in machine.toml are the owner's holds, which this job leaves as they are, and their
// desired releases in office.lock are bumped as `office bump` bumps them, installing nothing.
import { dirname, join, relative } from "node:path";
import { Effect, FileSystem, Result, Schema, Stream } from "effect";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { git } from "../git.ts";
import { entryPattern, toolPins } from "../features/mise-integration/mise-toml.ts";
import { miseExecutable } from "../features/tools/mise-bootstrap.ts";
import { miseInstallCommand } from "../features/tools/firewall.ts";
import { machineFile, pinnedMachineFiles } from "../features/mise-integration/delivery.ts";
import { type Document, isMap, isNode, isScalar, parseDocument } from "yaml";

import { type Office, OfficeError } from "../office.ts";
import { newestRelease, pinFor } from "../features/tools/releases.ts";
import { atomicWrite } from "../lib/atomic-write.ts";
import type { Stage } from "../report/index.ts";
import { decode, openDecodeOptions } from "../parse.ts";
import type { LockedTool } from "../lock-schema.ts";
import { type PinnedTool, pinnedTools } from "../schema.ts";
import { compareVersions as compareSemver, editLock, lockFile, lockSections, readLockText } from "../versions.ts";
import { wantedPins } from "../features/tools/runtime-pins.ts";
import { type GatheredPackage, gatherPackages, problemLines } from "../gather.ts";
import { admitTools, heldKeys } from "../features/tools/admission.ts";
import { attestation, firewalledMise, spawnRun } from "../features/tools/host.ts";
import { selectTools } from "../features/tools/selection.ts";
import { httpClient } from "../lib/http.ts";
import { plain } from "../lib/plain.ts";
import { up } from "./compose.ts";
import { commandOffice, inReader, OfficeFlag, VerboseFlag, withReporter } from "./invocation.ts";

/**
 * How old a release must be before the job takes it: a runtime's own age under `tools`, else the
 * office's `minimum_release_age`; a mise tool (`runtime` undefined) always takes the office's,
 * which is also what its package manager waits in the office's environment.
 */
export function ageFor(office: Office, runtime?: PinnedTool): string {
  return runtime === undefined ? office.tools.minimumReleaseAge : office.tools.runtimes[runtime].minimumReleaseAge;
}

/**
 * Who the job's commit is by, set for that commit only: the office's identity from office.yaml,
 * else "office cron", so a job never fails for a missing identity.
 */
function committer(office: Office) {
  return { name: office.git?.name ?? "office cron", email: office.git?.email ?? "office-cron@localhost" };
}

/** A pin the job moved. */
type Move = { tool: string; from: string; to: string };

/** What a mise run said: whether it succeeded, its trimmed output, its standard error, and its first error line. */
type MiseRun = { ok: boolean; out: string; stderr: string; error: string };

/** Runs mise (or the command that runs it) in `cwd`, never asking: mise's own output is kept, not shown. */
const mise = Effect.fnUntraced(function* (executable: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv = {}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // Not detached, as mise stops with a Ctrl+C in the terminal.
  const command = ChildProcess.make(executable, args, { cwd, env: { ...env, MISE_YES: "1" }, extendEnv: true, detached: false, stdin: "ignore", stdout: "pipe", stderr: "pipe" });

  const [stdout, stderr, status] = yield* Effect.scoped(Effect.gen(function* () {
    const child = yield* spawner.spawn(command);

    return yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode], { concurrency: "unbounded" });
  })).pipe(Effect.catch((error) => Effect.succeed(["", error.message, 1] as const)));

  const errors = stderr.split("\n").filter((line) => line.includes("ERROR") && !line.includes("MISE_VERBOSE"));

  // mise ends every failure with a hint to rerun verbosely; the first error line says what failed.
  return { ok: status === 0, out: stdout.trim(), stderr, error: errors[0]?.replace(/^.*?ERROR\s*/, "") ?? (stderr.trim() || `exit ${status}`) } satisfies MiseRun;
});

/** Compares dotted versions part by part, numerically where both parts are numbers. */
function compareVersions(left: string, right: string): number {
  const a = left.replace(/^v/, "").split(/[.+-]/);
  const b = right.replace(/^v/, "").split(/[.+-]/);

  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const [x = "0", y = "0"] = [a[index], b[index]];
    const order = /^\d+$/.test(x) && /^\d+$/.test(y) ? Number(x) - Number(y) : x.localeCompare(y);

    if (order !== 0) return Math.sign(order);
  }

  return 0;
}

/** A [tools] line with its version replaced, and everything else on it, a trailing comment too, as it was. */
export function withVersion(line: string, version: string): string {
  return line.replace(entryPattern, (_, indent: string, name: string, middle: string, _version: string, rest: string) => `${indent}${name}${middle}${version}${rest}`);
}

const Outdated = Schema.Record(Schema.String, Schema.Struct({ requested: Schema.String, current: Schema.NullOr(Schema.String), latest: Schema.String }));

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
  const moves: Move[] = [];
  const failures: string[] = [];

  if (!pins.length) return { moves, failures };

  if (executable === undefined) return { moves, failures: ["no usable mise in office's host-tools or on PATH; run office setup --install-deps"] };

  yield* stage.detail(`${relative(office.dir, path)}: checking ${pins.length} tool pins`);
  const age = ageFor(office);
  const batch = yield* mise(executable, ["outdated", "--bump", "--json", "--", ...pins.map(pin => `${pin.tool}@${pin.version}`)], dir, { MISE_MINIMUM_RELEASE_AGE: age });

  if (!batch.ok) return { moves, failures: [`mise outdated: ${batch.error}`] };

  let parsed;

  try {
    parsed = decode(Outdated, JSON.parse(batch.out), openDecodeOptions);
  } catch {
    return { moves, failures: ["mise outdated returned invalid JSON"] };
  }

  if (Result.isFailure(parsed)) return { moves, failures: [`mise outdated: ${parsed.failure[0]}`] };

  // mise can return successful JSON for the other tools when one backend failed.
  for (const line of batch.stderr.split("\n")) {
    if (/could not check .* for updates/i.test(line)) failures.push(line.trim());
  }

  const outdated = parsed.success;
  const renamed = new Set(Object.entries(outdated).flatMap(([key, row]) => pins.some(pin => pin.tool === key) ? [] : [row.requested]));

  for (const pin of pins) {
    const row = outdated[pin.tool];
    let latest = row?.latest;

    // mise keys aliases like "nodejs" by canonical name ("node"). Resolve ambiguous rows
    // through the original name rather than applying another tool's version.
    if (!row && renamed.has(pin.version)) {
      const resolved = yield* mise(executable, ["latest", pin.tool, "--minimum-release-age", age], dir);

      if (!resolved.ok) {
        failures.push(`${pin.tool}: ${resolved.error}`);
        continue;
      }

      latest = resolved.out;
    }

    if (!latest || (row && row.requested !== pin.version) || compareVersions(latest, pin.version) <= 0) continue;

    // An installed exact request resolves to itself. For an uninstalled candidate, ask
    // mise to distinguish an exact pin from a range rather than guessing its syntax.
    if (row?.current !== pin.version) {
      if (row?.current != null) continue;

      const exact = yield* mise(executable, ["latest", `${pin.tool}@${pin.version}`], dir);

      if (!exact.ok || exact.out !== pin.version) continue;
    }

    yield* stage.detail(`Installing ${pin.tool} ${latest}`);
    const { command, prefix, env } = yield* miseInstallCommand(office, executable);
    const installed = yield* mise(command, [...prefix, "install", `${pin.tool}@${latest}`], dir, env);

    if (!installed.ok) {
      failures.push(`${pin.tool} ${pin.version} → ${latest}: install failed: ${installed.error}`);
      continue;
    }

    lines[pin.index] = withVersion(lines[pin.index], latest);
    moves.push({ tool: pin.tool, from: pin.version, to: latest });
  }

  if (moves.length > 0) yield* fs.writeFileString(path, lines.join("\n"));

  return { moves, failures };
});

/** A text edit: `value` in place of `start`–`end`. */
type Edit = { start: number; end: number; value: string };

/** The indentation of the line `at` is on, up to `at`. */
function columnOf(text: string, at: number): number {
  return at - text.lastIndexOf("\n", at - 1) - 1;
}

/** Where the line after the one `at` is on starts. */
function nextLine(text: string, at: number): number {
  const newline = text.indexOf("\n", at);

  return newline === -1 ? text.length : newline + 1;
}

/**
 * The edit that sets one runtime's version under `tools`: the
 * version's text replaced in the short form (`opencode: 2.3.2`) or in a mapping, flow or block
 * (`{ version: 2.3.2, minimum_release_age: 0d }`), in the quotes it had; a mapping without one gets
 * `version` first; a runtime the block doesn't list is added after its last entry, in the short form.
 */
function versionEdit(document: Document, text: string, tool: PinnedTool, version: string): Edit {
  const entry = document.getIn(["tools", tool], true);
  const scalar = isMap(entry) ? entry.get("version", true) : entry;

  if (isScalar(scalar) && scalar.range !== undefined && scalar.range !== null) {
    const quote = text[scalar.range[0]];

    return { start: scalar.range[0], end: scalar.range[1], value: quote === "'" || quote === '"' ? `${quote}${version}${quote}` : version };
  }

  if (isMap(entry) && entry.range !== undefined && entry.range !== null) {
    if (entry.flow === true) {
      const open = text.indexOf("{", entry.range[0]) + 1;

      return { start: open, end: open, value: ` version: ${version},` };
    }

    const first = entry.items[0]?.key;
    const start = isNode(first) ? first.range?.[0] : undefined;

    if (start !== undefined) return { start, end: start, value: `version: ${version}\n${" ".repeat(columnOf(text, start))}` };
  }

  const map = document.get("tools", true);

  if (entry === undefined && isMap(map) && map.flow !== true && map.items.length > 0) {
    const first = map.items[0].key;
    const last = map.items[map.items.length - 1];
    const indent = isNode(first) && first.range !== undefined && first.range !== null ? columnOf(text, first.range[0]) : 2;
    const end = isNode(last.value) ? last.value.range?.[1] : isNode(last.key) ? last.key.range?.[1] : undefined;

    if (end !== undefined) {
      const at = nextLine(text, Math.max(end - 1, 0));
      const newline = at > 0 && text[at - 1] !== "\n" ? "\n" : "";

      return { start: at, end: at, value: `${newline}${" ".repeat(indent)}${tool}: ${version}\n` };
    }
  }

  throw new OfficeError({ message: `set tools.${tool} to ${version} in office.yaml by hand` });
}

/**
 * Rewrites only the text of each moved version under office.yaml's `tools`, so every comment,
 * quote and the layout stay as the user wrote them.
 */
export function setVersions(text: string, moves: { tool: PinnedTool; to: string }[]): string {
  const document = parseDocument(text, { keepSourceTokens: true });
  const edits = moves.map((move) => versionEdit(document, text, move.tool, move.to));

  return edits.sort((left, right) => right.start - left.start).reduce((result, edit) => `${result.slice(0, edit.start)}${edit.value}${result.slice(edit.end)}`, text);
}

/** A failure the job reports as a line and goes on past: its message. */
function failureText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Bumps the runtimes' versions office.yaml pins to the highest release of each line at least its age
 * old, rewriting office.yaml (keeping its comments and layout) and office.lock. A lookup that
 * fails (GitHub's rate limit, no network) skips that tool and is reported.
 */
/** What bumping the runtimes' versions moved and couldn't, and the files it changed. */
type VersionBump = { moves: Move[]; failures: string[]; changed: string[] };

const upgradeVersions = Effect.fnUntraced(function* (office: Office, stage: Stage) {
  const none: VersionBump = { moves: [], failures: [], changed: [] };

  if (!office.tools.pinsVersions) {
    yield* stage.note("office.yaml pins no runtime versions; using the defaults");

    return none;
  }

  const wanted = yield* wantedPins(office).pipe(Effect.mapError(failureText), Effect.result);

  if (Result.isFailure(wanted)) return { ...none, failures: [`office.yaml's versions: ${wanted.failure}`] };

  const lock = wanted.success;
  const moves: (Move & { tool: PinnedTool })[] = [];
  const failures: string[] = [];
  const next = { ...lock };

  const cache = join(office.state, "release-pages");
  const now = new Date();
  const errors = new Map<PinnedTool, string>();

  yield* stage.detail("Checking runtime releases in office.yaml");
  yield* Effect.forEach(pinnedTools, (tool) => Effect.gen(function* () {
    const { chosen } = yield* newestRelease(tool, ageFor(office, tool), now, cache).pipe(Effect.mapError(failureText));

    if (chosen && compareSemver(chosen.version, next[tool].version) > 0) {
      next[tool] = yield* pinFor(tool, chosen.version, chosen.release).pipe(Effect.mapError(failureText));
    }
  }).pipe(Effect.catch((error) => Effect.sync(() => {
    errors.set(tool, `${tool}: skipped, its release lookup failed (${error})`);
  }))), { concurrency: 3, discard: true });

  for (const tool of pinnedTools) {
    const error = errors.get(tool);

    if (error !== undefined) failures.push(error);
    else if (next[tool].version !== lock[tool].version) moves.push({ tool, from: lock[tool].version, to: next[tool].version });
  }

  if (moves.length === 0) return { ...none, failures };

  const path = join(office.dir, "office.yaml");

  // office.yaml is read and written under the lease office.lock's writers hold, so a package
  // publication meanwhile isn't put back.
  const edited = yield* editLock(office.dir, (sections) => Effect.gen(function* () {
    const text = yield* readText(path);
    const { mode } = yield* (yield* FileSystem.FileSystem).stat(path);

    yield* plain(() => atomicWrite(path, setVersions(text, moves), mode & 0o777));
    sections.runtime = next;
  }), { replacing: "runtime" }).pipe(
    // atomicWrite is plain and throws Node's errors, which plain() keeps as defects: any failure is the line.
    Effect.catchDefect(defect => Effect.fail(defect)),
    Effect.mapError(failureText),
    Effect.result,
  );

  if (Result.isFailure(edited)) return { ...none, failures: [`office.yaml's versions: ${edited.failure}`] };

  return { moves, failures, changed: ["office.yaml", lockFile] };
});

/**
 * Bumps the desired releases of the packages' shared tools in office.lock, as office bump does;
 * installs nothing. `notes` are what the selection said besides its failures, mise's warnings
 * included, whether or not it succeeded.
 */
const bumpShared = Effect.fnUntraced(function* (office: Office, packages: readonly GatheredPackage[]) {
  const read = readLockText(office.dir).pipe(Effect.map(text => {
    const tools = lockSections(text).tools;

    return tools.ok ? tools.value : new Map<string, LockedTool>();
  }));

  if ((yield* admitTools(office, packages)).managed.length === 0) return { moves: [], failures: [], notes: [] };
  const before = yield* read;
  const firewalled = yield* firewalledMise(office);

  if (!firewalled.ok) return { moves: [], failures: [`the packages' shared tools aren't bumped: ${firewalled.reason}`], notes: [] };
  const { tools } = firewalled;
  const selection = yield* selectTools(office, packages, { ...tools.inputs, run: spawnRun(), env: process.env });
  const notes = [attestation(tools), ...selection.lines.filter(line => !line.startsWith("FAILED"))];

  if (!selection.ok) return { moves: [], failures: selection.lines.filter(line => line.startsWith("FAILED")).map(line => line.slice("FAILED ".length)), notes };

  const moves = [...(yield* read)].flatMap(([tool, { version }]) => {
    const from = before.get(tool)?.version;

    return from !== version ? [{ tool, from: from ?? "none", to: version }] : [];
  });

  return { moves, failures: [], notes };
});

export const upgradeTools = Effect.fn("upgrade.upgradeTools")(function* (office: Office, stage: Stage, { commit }: { commit: boolean }) {
  const fs = yield* FileSystem.FileSystem;
  // The office's own files only: never one inside a working repository or under references/. The
  // versions of the packages' tools are the office's too, with the same ages.
  const officeToml = join(office.dir, "mise.toml");
  const files = [...((yield* fs.exists(officeToml)) ? [officeToml] : []), ...(yield* pinnedMachineFiles(office))];
  const executable = yield* miseExecutable();

  const changed: string[] = [];
  const report: (Move & { file: string })[] = [];
  const failures: string[] = [];
  let skipped = false;
  const shared = yield* gatherPackages(office, { machine: true });
  // The owner's holds of shared tools in machine.toml, which only the owner moves.
  const held = shared.complete ? yield* heldKeys(office, shared.packages) : new Set<string>();

  if (!shared.complete) failures.push(`the packages didn't load (${problemLines(shared.problems).join("; ") || [...shared.unread].join(", ")}), so their shared tools aren't bumped and ${machineFile} is left as it is`);

  const skipDirty = Effect.fnUntraced(function* (paths: string[]) {
    if (!commit || (yield* plain(() => git(["status", "--porcelain", "--", ...paths], office.dir))) === "") return false;

    yield* stage.warn(`Skipped ${paths.join(" and ")}: uncommitted changes`);
    skipped = true;

    return true;
  });

  for (const path of files) {
    const name = relative(office.dir, path);

    const project = dirname(path);
    const lock = join(project, "mise.lock");
    const paths = path === officeToml ? [name, relative(office.dir, lock)] : [name];

    if (yield* skipDirty(paths)) continue;

    if (!shared.complete && name === machineFile) continue;

    const before = path === officeToml && (yield* fs.exists(lock)) ? { pins: yield* fs.readFile(path), lock: yield* fs.readFile(lock) } : undefined;
    const result = yield* upgradeFile(office, path, stage, executable, name === machineFile ? held : undefined);

    for (const failure of result.failures) failures.push(`${name}: ${failure}`);

    if (result.moves.length === 0 || executable === undefined) continue;

    // The lock file, when the office uses one, follows the pins of the mise.toml beside it. The
    // machine-wide files apply through the global conf.d, which no lock in the office covers.
    if (before) {
      const locked = yield* mise(executable, ["lock"], project);

      if (!locked.ok) {
        yield* fs.writeFile(path, before.pins);
        yield* fs.writeFile(lock, before.lock);
        failures.push(`${name}: mise lock failed: ${locked.error}`);
        continue;
      }

      changed.push(relative(office.dir, lock));
    }

    changed.push(name);
    report.push(...result.moves.map((move) => ({ ...move, file: name })));
  }

  const versions = office.tools.pinsVersions && (yield* skipDirty(["office.yaml", lockFile]))
    ? { changed: [], moves: [], failures: [] }
    : yield* upgradeVersions(office, stage);

  for (const failure of versions.failures) failures.push(failure);

  changed.push(...versions.changed);
  report.push(...versions.moves.map((move) => ({ ...move, file: "office.yaml" })));

  // office.lock the runtime pins just changed was clean before them: this job's own change, not the user's.
  if (shared.complete && (changed.includes(lockFile) || !(yield* skipDirty([lockFile])))) {
    const desired = yield* bumpShared(office, shared.packages);

    // mise's warnings, such as a release its age left out or a backend without dates, reach the job's output.
    for (const note of desired.notes) {
      if (/^mise\s+WARN\b/.test(note)) yield* stage.warn(note);
      else yield* stage.note(note);
    }

    failures.push(...desired.failures);
    report.push(...desired.moves.map((move) => ({ ...move, file: lockFile })));

    if (desired.moves.length > 0 && !changed.includes(lockFile)) changed.push(lockFile);
  }

  if (commit && report.length > 0) {
    const where = (move: { file: string }) => (move.file === "mise.toml" || move.file === "office.yaml" ? "" : ` in ${move.file.endsWith("/mise.toml") ? dirname(move.file) : move.file}`);
    const subject = `chore: bump ${report.map((move) => `${move.tool} ${move.from} → ${move.to}${where(move)}`).join(", ")}`;
    const body = report.map((move) => `- ${move.file}: ${move.tool} ${move.from} → ${move.to}`).join("\n");

    const { name, email } = committer(office);

    yield* plain(() => git(["-c", `user.name=${name}`, "-c", `user.email=${email}`, "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", subject, "-m", body, "--", ...changed], office.dir));
    yield* stage.note(subject);
  } else {
    for (const move of report) yield* stage.note(`${move.file}: ${move.tool} ${move.from} → ${move.to}`);
  }

  for (const failure of failures) yield* stage.error(failure);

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
  ({ commit, apply }) => inReader(Effect.gen(function* () {
    const office = yield* commandOffice;

    yield* withReporter("upgrade-tools", office, reporter => Effect.gen(function* () {
      yield* upgradeTools(office, yield* reporter.stage("Tool pins", { key: "tools" }), { commit });

      if (apply) {
        const stage = yield* reporter.stage("Services", { key: "services" });
        const updated = yield* commandOffice;

        yield* stage.done(yield* up(updated, { upgrade: true }));
      }

      yield* reporter.finish([]);
    }), { verbose: yield* VerboseFlag }).pipe(Effect.provide(httpClient));
  })),
).pipe(
  Command.withDescription("bump exact pins in mise.toml files, machine.toml and office.yaml's tools to releases at least minimum_release_age old (or a runtime's own)"),
  Command.withGlobalFlags([OfficeFlag, VerboseFlag]),
);
