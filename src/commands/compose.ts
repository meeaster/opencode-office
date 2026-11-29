// Runs an office's containers: the tool's compose.yaml (executor), the services packages
// contribute (src/features/compose/package-services.ts), and the office's own compose.yaml when it
// has one, as the compose project office-<name>. OpenCode runs on the host; `office up` also
// installs the office's tools, and packages' `up` functions, such as cron's timers, run last.
//
// `office up` runs the versions it last applied (the state folder's applied.json) and says what
// office.yaml has moved to since; `office up --upgrade` applies those, after backing up what the
// upgrade migrates. Neither ever runs an older Executor than the office has run.
import { Cause, Clock, Config, Console, Effect, Exit, FileSystem, Option, type PlatformError, Schedule, Stream } from "effect";
import { Command, Flag } from "effect/cli";
import * as HttpClient from "effect/http/HttpClient";
import { ChildProcess } from "effect/process";
import { join } from "node:path";

import { hostTool } from "../features/tools/host-tools.ts";
import { releaseMachine as releaseOwnedMachine } from "../features/machine/owned-files.ts";
import { machineReconciliation } from "../features/machine/plan.ts";
import { CommandFailed, progress, say, streamChecked, warn } from "../report/index.ts";
import { displayLines } from "../report/reporter.ts";
import { type Gathered, gatherPackages, problemLines } from "../gather.ts";
import { runPackageHooks } from "../lifecycle-inputs.ts";
import { type Office, OfficeError, readEnvFile } from "../office.ts";
import { markServerStopped, planServer, serverIncumbent, startServer } from "../features/opencode/host-server.ts";
import { claim } from "../features/machine/record.ts";
import { globalConfD } from "../features/mise-integration/machine-files.ts";
import { installSfw, miseInstallCommand } from "../features/tools/firewall.ts";
import { removeUnwantedServer, requireServerConsent, stopRecordedServer, writeServerUnit } from "../features/opencode/server-units.ts";
import { machineFiles } from "../features/mise-integration/delivery.ts";
import { appliedSpawns, packageComposeFile, serviceFiles, serviceSettings, type UpgradedServices } from "../features/compose/services.ts";
import { preparePackageServices } from "../features/compose/package-services.ts";
import { sweepSpawned } from "../features/compose/package-spawns.ts";
import { precheckUnits, reconcileUnits, removeUnits } from "../features/systemd/units.ts";
import type { Lock } from "../lock-schema.ts";
import { prepareSecrets } from "../features/secrets/secrets.ts";
import { unpackedCompose } from "../tool.ts";
import { changes, describeMove, executorImage, readApplied, wantedPins, writeApplied } from "../features/tools/runtime-pins.ts";
import { compareVersions, defaultPins } from "../versions.ts";
import { connection } from "../features/executor/executor.ts";
import { precheckTools, reconcileTools } from "../features/tools/host.ts";
import { runToolPostinstalls } from "../features/tools/postinstall.ts";
import { ports } from "../lib/ports.ts";
import { plain, plainPromise } from "../lib/plain.ts";
import { runReader } from "../loader/installed/reader.ts";
import { commandOffice, exitStatus, inReader, OfficeFlag, VerboseFlag, withReporter } from "./invocation.ts";

// Plain code throws more than OfficeError, which plain() keeps as a defect: where office goes on
// past any failure of a step, as it did, the step's failure is data.
const anyFailure = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, unknown, R> => effect.pipe(Effect.catchDefect(defect => Effect.fail(defect)));

function messageOf(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

/** A file or process failure as the one line the user sees, in the platform's words. */
const platformFailure = (error: PlatformError.PlatformError) => new OfficeError({ message: error.message });

/** The pins the containers run: the last applied, else what office.yaml asks for, else the tool's defaults. */
export const runningPins = Effect.fn("compose.runningPins")(function* (office: Office) {
  const applied = yield* plain(() => readApplied(office));

  if (applied !== undefined) return applied.pins;

  return yield* anyFailure(plain(() => wantedPins(office))).pipe(Effect.orElseSucceed(() => defaultPins));
});

/** What office adds to the environment of `docker compose`, over this process's own. */
const environment = Effect.fnUntraced(function* (office: Office, pins: Lock) {
  return {
    ...yield* plain(() => serviceSettings(office)),
    // Default provenance changes cached builds' image IDs, making Compose recreate unchanged services.
    BUILDX_NO_DEFAULT_ATTESTATIONS: yield* Config.String("BUILDX_NO_DEFAULT_ATTESTATIONS").pipe(Config.withDefault("1"), Effect.orDie),
    // The caller's own profiles don't apply to the office's project.
    COMPOSE_PROFILES: "",
    OFFICE_NAME: office.name,
    OFFICE_DIR: office.dir,
    OFFICE_STATE: office.state,
    OFFICE_EXECUTOR_IMAGE: executorImage(pins.executor),
    // OpenCode as the office's containers reach it, such as a dashboard's API.
    OFFICE_OPENCODE_URL: office.opencode.containerUrl,
  };
});

type ComposeOptions = { capture?: boolean; pins?: Lock };

/**
 * Runs `docker compose` for the office; with `capture`, succeeds with its output instead of
 * printing it. Without, the child gets this terminal (stdin, stdout and stderr) and this process
 * group, so Ctrl+C reaches it as it does office. A failure reads as execFileSync's did: the command,
 * then what it printed on stderr.
 */
export const compose = Effect.fn("compose.compose")(function* (office: Office, args: string[], { capture = false, pins }: ComposeOptions = {}) {
  const env = yield* environment(office, pins ?? (yield* runningPins(office)));
  const argv = yield* composeArguments(office, args);

  const result = yield* Effect.scoped(Effect.gen(function* () {
    if (!capture) {
      const child = yield* ChildProcess.make("docker", argv, { env, extendEnv: true, detached: false, stdin: "inherit", stdout: "inherit", stderr: "inherit" });

      return { status: Number(yield* child.exitCode), stdout: "", stderr: "" };
    }

    const child = yield* ChildProcess.make("docker", argv, { env, extendEnv: true, detached: false, stdin: "ignore" });
    const [stdout, stderr, status] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode], { concurrency: "unbounded" });

    return { status: Number(status), stdout, stderr };
  })).pipe(Effect.mapError(platformFailure));

  if (result.status !== 0) return yield* new OfficeError({ message: `Command failed: docker ${argv.join(" ")}${result.stderr === "" ? "" : `\n${result.stderr}`}` });

  return result.stdout.trim();
});

/**
 * `docker compose` for the office without blocking, its output to the running stage (Compose's
 * progress goes to a taskLog on a terminal, and is kept back without one unless it fails).
 */
const composeStreamed = Effect.fnUntraced(function* (office: Office, args: string[], { pins }: Omit<ComposeOptions, "capture"> = {}) {
  const env = yield* environment(office, pins ?? (yield* runningPins(office)));
  const argv = yield* composeArguments(office, args);

  // The reporter's runner replaces the environment rather than adding to it.
  yield* plainPromise(() => streamChecked("docker", argv, { env: { ...process.env, ...env } }));
});

/** The `docker compose` arguments for the office: its project and files, in the order Compose merges them, then `args`. */
export const composeArguments = Effect.fn("compose.composeArguments")(function* (office: Office, args: string[]) {
  const fs = yield* FileSystem.FileSystem;
  const files = ["-f", yield* plain(() => unpackedCompose())];

  // After the tool's file, so they can't change executor, and before the office's own, which can
  // override a package's service.
  for (const file of yield* plain(() => serviceFiles(office))) files.push("-f", file);

  if (yield* fs.exists(join(office.dir, "compose.yaml")).pipe(Effect.orElseSucceed(() => false))) files.push("-f", join(office.dir, "compose.yaml"));

  return ["compose", "-p", `office-${office.name}`, ...files, ...args];
});

/** Requires the OpenCode server's password, which only the user can put in the office's state. */
const prepareState = Effect.fnUntraced(function* (office: Office) {
  const secrets = join(office.state, "secrets.env");

  if ((yield* plain(() => readEnvFile(secrets))).OPENCODE_PASSWORD === undefined) {
    return yield* new OfficeError({ message: `office needs the password of the OpenCode server at ${office.opencode.url} as OPENCODE_PASSWORD in ${secrets}. For the OpenCode background service:
  mkdir -p ${office.state} && (umask 077; echo "OPENCODE_PASSWORD=$(opencode service get password)" >> ${secrets})` });
  }
});

// The office package's plugin reads the office-executor MCP server's address (Executor's published
// loopback port) and token from these files. They are gitignored.
const executorFiles = { url: ".opencode/office-executor.url", token: ".opencode/office-executor.token" };

const writeExecutorFiles = Effect.fnUntraced(function* (office: Office) {
  const fs = yield* FileSystem.FileSystem;
  const executor = yield* anyFailure(plain(() => connection(office))).pipe(Effect.orElseSucceed(() => undefined));

  if (executor === undefined) return yield* plain(() => say("no Executor token yet, so sessions can't reach the office-executor MCP server; see README.md", "office: "));

  yield* fs.writeFileString(join(office.dir, executorFiles.url), `${executor.url}\n`).pipe(Effect.mapError(platformFailure));
  yield* fs.writeFileString(join(office.dir, executorFiles.token), `${executor.token}\n`, { mode: 0o600 }).pipe(Effect.mapError(platformFailure));
});

const removeExecutorFiles = Effect.fnUntraced(function* (office: Office) {
  const fs = yield* FileSystem.FileSystem;

  for (const file of Object.values(executorFiles)) yield* fs.remove(join(office.dir, file), { force: true }).pipe(Effect.mapError(platformFailure));
});

/**
 * Runs `mise install` in `dir`, through sfw where it applies, its output to the running stage; a
 * failure must not keep the office from starting, so it is a warning with mise's last lines.
 */
const miseInstall = Effect.fnUntraced(function* (office: Office, dir: string, trust: string[] = []) {
  yield* plain(() => progress(`installing tools with mise in ${dir}`));

  yield* anyFailure(Effect.gen(function* () {
    for (const config of trust) {
      const mise = yield* plain(() => hostTool("mise"));

      yield* plainPromise(() => streamChecked(mise, ["trust", "--quiet", config]));
    }

    const mise = yield* plain(() => hostTool("mise"));
    const { command, prefix, env } = yield* plain(() => miseInstallCommand(office, mise));

    yield* plainPromise(() => streamChecked(command, [...prefix, "install", "--quiet"], { cwd: dir, env }));
  })).pipe(Effect.catch(error => {
    const lines = error instanceof CommandFailed ? displayLines(`${error.result.stdout}\n${error.result.stderr}`).slice(-5) : [String(error)];

    return plain(() => warn(`mise install failed in ${dir}${lines.length > 0 ? `:\n${lines.join("\n")}` : ""}`, `office: mise install failed in ${dir}`));
  }));
});

/**
 * Trusts and installs the office's mise.toml with the host's mise, then the office's machine-wide
 * files (the packages' fragments in .office/mise/ and machine.toml). Those
 * load only through their links in mise's global conf.d, which need no trust, and a
 * mise.toml in the office may pin the same tool at another version, so they install from the
 * filesystem root, where only global config applies; their postinstall hooks run there.
 */
const installTools = Effect.fnUntraced(function* (office: Office) {
  const fs = yield* FileSystem.FileSystem;
  const config = join(office.dir, "mise.toml");

  if (yield* fs.exists(config).pipe(Effect.orElseSucceed(() => false))) yield* miseInstall(office, office.dir, [config]);

  if ((yield* plain(() => machineFiles(office))).length === 0) return;

  if ((yield* plain(() => claim(office))).kind !== "ours") {
    const confD = yield* plain(() => globalConfD());

    return yield* plain(() => say(`machine.toml and the packages' setup in .office/mise/ aren't linked into ${confD}, so they apply nowhere and nothing installs them; run office setup (unattended: office setup --manage-machine), then office sync and office up`, "office: "));
  }

  yield* miseInstall(office, "/");
});

/** Runs docker without blocking, its output (such as BuildKit's plain progress) to the running stage. */
const docker = (args: string[]) => plainPromise(() => streamChecked("docker", args));

/** The image that runs the backups of Docker volumes. */
const backupImage = "debian:13-slim@sha256:a72b4433de1cf7d6bae0c4cee74d0547f58601a643b3375f070c51600d63b6b2";

const stamp = Effect.map(Clock.currentTimeMillis, (now) => new Date(now).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z"));

/** Writes a Docker volume as the tarball `file` in the backups folder `dir`, owned by the user; succeeds with its path. */
const backUpVolume = Effect.fnUntraced(function* (dir: string, volume: string, file: string) {
  yield* plain(() => progress(`backing up the volume ${volume}`));
  yield* docker(["run", "--rm", "-v", `${volume}:/data:ro`, "-v", `${dir}:/backup`, backupImage, "sh", "-c", `tar -czf /backup/${file} -C /data . && chown ${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0} /backup/${file}`]);

  return join(dir, file);
});

/** The Docker CLI doesn't distinguish a missing volume from denied access by exit code.
 * Require its exact name before mounting it for backup; never turn lookup failure into a skip. */
const requireBackupVolume = Effect.fnUntraced(function* (volume: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(volume)) return yield* new OfficeError({ message: "package volume backup requires a resolved Docker volume name" });

  // Undefined when docker didn't start or didn't finish within 30 seconds.
  const result = yield* Effect.scoped(Effect.gen(function* () {
    const child = yield* ChildProcess.make("docker", ["volume", "inspect", "--format", "{{.Name}}", volume], { detached: false, stdin: "ignore", stderr: "ignore" });
    const [stdout, status] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode], { concurrency: "unbounded" });

    return { status: Number(status), stdout };
  })).pipe(Effect.timeoutOption("30 seconds"), Effect.map(Option.getOrUndefined), Effect.orElseSucceed(() => undefined));

  if (result?.status === 0 && result.stdout.replace(/\r?\n$/, "") === volume) return;

  const status = result === undefined ? "did not complete" : result.status === 0 ? "unexpected name" : `exit ${result.status}`;

  return yield* new OfficeError({ message: `docker volume inspect ${volume}: ${status}; upgrade stopped. Verify the old volume and access in the current Docker context before retrying.` });
});

/**
 * Stops the services of each package whose compose file an upgrade replaces and backs up the named
 * volumes its applied file declares. If any cannot be verified, keep the applied definition.
 * Succeeds with where each went.
 */
const backUpPackages = Effect.fnUntraced(function* (office: Office, upgraded: UpgradedServices[]) {
  const fs = yield* FileSystem.FileSystem;
  const dir = join(office.state, "backups");
  const written: string[] = [];

  for (const item of upgraded) {
    if (item.services.length > 0) yield* composeStreamed(office, ["stop", ...item.services]);

    for (const volume of item.volumes) {
      yield* requireBackupVolume(volume);

      yield* fs.makeDirectory(dir, { recursive: true }).pipe(Effect.mapError(platformFailure));
      written.push(yield* backUpVolume(dir, volume, `${yield* stamp}-package-${item.name}-${volume}.tar.gz`));
    }
  }

  return written;
});

/**
 * Backs up what an upgrade migrates, with the containers stopped so the files are consistent:
 * Executor's data volume as a tarball. Succeeds with where each went.
 */
const backUp = Effect.fnUntraced(function* (office: Office, tools: Set<string>, from: Lock) {
  const fs = yield* FileSystem.FileSystem;
  const dir = join(office.state, "backups");
  const written: string[] = [];

  yield* fs.makeDirectory(dir, { recursive: true }).pipe(Effect.mapError(platformFailure));

  if (tools.has("executor")) {
    yield* composeStreamed(office, ["stop", "executor"], { pins: from });
    written.push(yield* backUpVolume(dir, `office-${office.name}_executor-data`, `${yield* stamp}-executor-${from.executor.version}.tar.gz`));
  }

  return written;
});

/** Refuses an older Executor than the office has run: its data migrates forward only. */
const guardDowngrade = Effect.fnUntraced(function* (office: Office, pins: Lock) {
  const highest = (yield* plain(() => readApplied(office)))?.highest.executor;

  if (highest !== undefined && compareVersions(pins.executor.version, highest) < 0) {
    return yield* new OfficeError({ message: `refusing executor ${pins.executor.version}: this office has run ${highest}, and its data can't go back to an older version. Set ${highest} or newer in office.yaml and run office pin` });
  }
});

/** Whether Executor's health check answers 200: asked every 2 seconds, each time for up to 5, 60 times at most. */
const waitForExecutor = Effect.gen(function* () {
  const { executor } = yield* plain(() => ports());

  const healthy = HttpClient.get(`http://127.0.0.1:${executor}/health`).pipe(
    Effect.timeout("5 seconds"),
    Effect.filterOrFail(response => response.status === 200, () => new OfficeError({ message: "Executor isn't ready" })),
  );

  return yield* healthy.pipe(Effect.retry({ schedule: Schedule.spaced("2 seconds"), times: 59 }), Effect.as(true), Effect.orElseSucceed(() => false));
});

/**
 * Chooses the versions to run. Without `upgrade`: the last applied, saying what is pending. With
 * it, or on an office's first run: what office.yaml asks for.
 */
const choosePins = Effect.fnUntraced(function* (office: Office, upgrade: boolean) {
  const applied = yield* plain(() => readApplied(office));

  if (applied === undefined) return { pins: yield* plain(() => wantedPins(office)), moved: [] };

  if (!upgrade) {
    yield* anyFailure(Effect.gen(function* () {
      const wanted = yield* plain(() => wantedPins(office));
      const pending = yield* plain(() => changes(office, applied.pins, wanted));

      if (pending.length > 0) {
        const described = yield* plain(() => pending.map((move) => describeMove(office, move)).join(", "));

        yield* plain(() => say(`running the applied versions; office up --upgrade applies ${described}`, "office: "));
      }
    })).pipe(Effect.catch(error => plain(() => say(`running the applied versions; ${messageOf(error)}`, "office: "))));

    return { pins: applied.pins, moved: [] };
  }

  const pins = yield* plain(() => wantedPins(office));

  return { pins, moved: yield* plain(() => changes(office, applied.pins, pins)) };
});

/** Says what the shared tools' step said; a failure stops up, naming each line that failed. */
const sharedToolsOutcome = Effect.fnUntraced(function* ({ ok, lines }: { ok: boolean; lines: string[] }) {
  for (const line of lines) {
    if (!line.startsWith("FAILED")) yield* plain(() => say(line, "office: "));
  }

  if (!ok) return yield* new OfficeError({ message: `the packages' shared tools stopped office up: ${lines.filter(line => line.startsWith("FAILED")).map(line => line.slice("FAILED ".length)).join("; ")}` });
});

/**
 * Starts the office's services; succeeds with a one-line summary of what runs. Every selected
 * package is gathered first, and nothing starts unless all of them load: `gathered` is the gathering
 * a finishing reader already made; standalone, `up` gathers itself. Packages' `up` functions run last.
 */
export const up = Effect.fn("compose.up")(function* (office: Office, { upgrade = false, gathered }: { upgrade?: boolean; gathered?: Gathered } = {}) {
  const packages = gathered ?? (yield* plainPromise(() => gatherPackages(office)));

  if (!packages.complete) return yield* new OfficeError({ message: `packages didn't load, so nothing was started: ${problemLines(packages.problems).join("; ") || `not loaded: ${[...packages.unread].join(", ")}`}; fix them and run office sync, then office up` });
  const inventory = packages.inventory;
  const managed = office.opencode.managed !== undefined;

  if (managed) yield* plain(() => requireServerConsent(office));

  yield* plain(() => progress("checking secrets, state and versions"));
  yield* plain(() => prepareSecrets(office));
  yield* prepareState(office);
  // What the shared tools would refuse from this machine's files alone stops up before any service starts.
  yield* sharedToolsOutcome(yield* plainPromise(() => precheckTools(office, packages, { upgrade })));
  // A destination office doesn't own, or a unit declaration it can't use, stops up the same way.
  yield* plain(() => precheckUnits(office, packages));

  if (managed) {
    yield* plain(() => planServer(office));
    yield* plainPromise(() => serverIncumbent(office, upgrade));
  }

  yield* plain(() => removeUnwantedServer(office));

  const { pins, moved } = yield* choosePins(office, upgrade);
  const applied = yield* plain(() => readApplied(office));
  const from = applied?.pins;

  yield* guardDowngrade(office, pins);

  const services = yield* plainPromise(() => preparePackageServices(office, upgrade, inventory));

  if (upgrade) {
    const what = [...moved.map((move) => `${move.tool} ${move.from} → ${move.to}`), ...services.upgraded.map((item) => `package ${item.name}'s ${packageComposeFile}`)];

    yield* plain(() => say(what.length === 0 ? "nothing to upgrade" : `upgrading ${what.join(", ")}`, "office: "));

    if (moved.length > 0 && from !== undefined) {
      for (const path of yield* backUp(office, new Set(moved.map((move) => move.tool)), from)) yield* plain(() => say(`backed up to ${path}`, "office: "));
    }

    for (const path of yield* backUpPackages(office, services.upgraded)) yield* plain(() => say(`backed up to ${path}`, "office: "));
  }

  // What the services of a package that stops created themselves goes with them, as on office down.
  const spawns = yield* plain(() => services.apply());
  const finishSweep = yield* plain(() => sweepSpawned(spawns, "removing what stopped packages' services created"));

  yield* plain(() => progress("starting the containers"));
  yield* composeStreamed(office, ["up", "-d", "--build", "--remove-orphans"], { pins });
  yield* plain(() => finishSweep());
  yield* writeExecutorFiles(office);

  // Before the tools, so their installs go through it.
  yield* plain(() => progress("installing Socket Firewall"));

  for (const line of yield* plainPromise(() => installSfw(office, pins.sfw))) yield* plain(() => say(line));

  // The packages' shared tools: plain up installs what is missing and holds the rest; --upgrade
  // stages every change first. A refusal or failed stage switches nothing and stops up here,
  // after recording the versions the containers now run: mise's own install, whose postinstall
  // hooks run the packages' installers with the applied bun first on PATH, the host's timers,
  // the managed server and the packages' up hooks would depend on the tools.
  yield* plain(() => progress("installing the packages' shared tools"));
  const tools = yield* plainPromise(() => reconcileTools(office, packages, { upgrade }));

  if (!tools.ok) yield* plain(() => writeApplied(office, pins));
  yield* sharedToolsOutcome(tools);

  yield* installTools(office);
  const failedPostinstalls = yield* plainPromise(() => runToolPostinstalls(office, packages.packages));

  // The containers run these pins now, whatever the packages' units do next.
  yield* plain(() => writeApplied(office, pins));
  const units = yield* plainPromise(() => reconcileUnits(office, packages, { upgrade }));

  for (const line of units.lines) yield* plain(() => say(line, "office: "));

  for (const line of units.pending) yield* plain(() => say(`pending: ${line}`, "office: "));

  if (units.failed.length > 0) return yield* new OfficeError({ message: `packages' user units: ${units.failed.join("; ")}; office up stopped there, before ${managed ? "the managed OpenCode server and " : ""}the packages' up functions` });

  if (managed) {
    yield* plain(() => progress("starting the managed OpenCode server"));

    // Tools installed above can change the resolved path of the office's gh or SOPS.
    const plan = yield* plain(() => planServer(office));
    const written = yield* plain(() => writeServerUnit(office, plan, { upgrade }));

    yield* plainPromise(() => startServer(office, plan, upgrade, written));
  }

  const hooks = yield* plain(() => runPackageHooks(office, packages, { phase: "up", toolPostinstallFailed: name => failedPostinstalls.has(name), starting: name => progress(`running package ${name}'s up`) }));

  for (;;) {
    const next = yield* plainPromise(() => hooks.next());

    if (next.done === true) break;
    const result = next.value;

    if (!result.ok) return yield* new OfficeError({ message: result.problem });

    for (const line of result.lines) yield* plain(() => say(line));
  }

  const packaged = (yield* plain(() => serviceFiles(office))).length;
  const executor = `Executor${packaged > 0 ? ` and the services of ${packaged} ${packaged === 1 ? "package" : "packages"}` : ""}`;

  return `${executor} running; OpenCode ${managed ? "served by this machine's managed service" : `at ${office.opencode.url}, which office doesn't manage`}`;
});

/** Setup starts only Executor until its local token exists; OpenCode then starts once. */
export const startExecutor = Effect.fn("compose.startExecutor")(function* (office: Office) {
  yield* plain(() => prepareSecrets(office, { allowMissingOwner: true }));
  yield* prepareState(office);

  const { pins } = yield* choosePins(office, false);

  yield* guardDowngrade(office, pins);
  yield* plain(() => progress("starting Executor"));
  yield* composeStreamed(office, ["up", "-d", "executor"], { pins });
  yield* plain(() => progress("waiting for Executor to answer"));

  if (!(yield* waitForExecutor)) return yield* new OfficeError({ message: "Executor didn't become ready; fix its startup and rerun office setup" });
});

/** Removes every file the office wrote on this machine, and its consent; succeeds with what changed. */
export const releaseMachine = Effect.fn("compose.releaseMachine")(function* (office: Office) {
  return yield* plain(() => releaseOwnedMachine(office, machineReconciliation));
});

/**
 * Stops the office's containers; packages' `down` functions, such as cron's removing its timers,
 * ran before. What packages'
 * services created themselves (their spawns labels) goes too: its containers first, since one
 * attached to the office's network keeps Compose from removing it, then its networks.
 */
export const down = Effect.fn("compose.down")(function* (office: Office) {
  // Whatever stops removing the units, the managed server still stops.
  const removed = yield* Effect.exit(Effect.gen(function* () {
    for (const line of yield* plain(() => removeUnits(office))) yield* plain(() => say(line, "office: "));
  }));

  yield* plain(() => markServerStopped(office));

  // A unit office refuses to remove fails down, after the managed server it was asked to stop stops.
  if (Exit.isFailure(removed)) {
    yield* plain(() => stopRecordedServer(office));

    return yield* removed;
  }

  yield* plain(() => stopRecordedServer(office));

  const spawns = yield* plain(() => [...appliedSpawns(office).values()]);
  const finishSweep = yield* plain(() => sweepSpawned(spawns, "removing what packages' services created"));
  const stopped = yield* Effect.exit(compose(office, ["down"]));

  yield* plain(() => finishSweep());
  yield* stopped;
  yield* removeExecutorFiles(office);
});

export const upCommand = Command.make(
  "up",
  { upgrade: Flag.Boolean("upgrade").pipe(Flag.withoutNegation, Flag.withDescription("apply office.yaml's newer versions; with managed host OpenCode, queue a restart or takeover"), Flag.withDefault(false)) },
  ({ upgrade }) => inReader(Effect.gen(function* () {
    const office = yield* commandOffice;

    yield* withReporter("up", office, reporter => Effect.gen(function* () {
      reporter.stage("Services", { key: "services" }).done(yield* up(office, { upgrade }));
      reporter.finish([]);
    }), { verbose: yield* VerboseFlag });
  })),
).pipe(
  Command.withDescription("start this office's containers, at the versions it last applied. With managed host OpenCode, up starts it"),
  Command.withGlobalFlags([OfficeFlag, VerboseFlag]),
);

/**
 * Runs each package's `down` in a shutdown reader bound to the published package set; returns
 * whether every package took part. Neither a reader that can't start nor one that fails stops the
 * caller, which runs the office's own shutdown next.
 */
const packageShutdown = Effect.fnUntraced(function* (office: Office) {
  // Down skips discovery so a broken package set can't stop it; still never pin or import through a redirected folder.
  const started = yield* Effect.exit(plainPromise(() => runReader(office.dir, ["--shutdown", office.dir])));

  if (Exit.isFailure(started)) {
    yield* Console.error(`office: the packages' shutdown couldn't start: ${messageOf(Cause.squash(started.cause))}`);

    return false;
  }

  if (started.value === undefined) {
    yield* Console.log("office: no package set is published, so no package took part in the shutdown");

    return true;
  }

  return started.value === 0;
});

// Down's own shutdown can't depend on the package set: its reader is started on its own.
export const downCommand = Command.make("down", {}, () => Effect.gen(function* () {
  const office = yield* commandOffice;
  const packaged = yield* packageShutdown(office);

  yield* down(office);

  if (!packaged) {
    yield* Console.error("office: the office's own shutdown completed, but not every package's (above)");
    yield* exitStatus(1);
  }
})).pipe(
  Command.withDescription("stop this office's containers; with managed host OpenCode, down stops it"),
  Command.withGlobalFlags([OfficeFlag]),
);
