// Runs an office's containers: the tool's compose.yaml (executor), the services packages
// contribute (src/features/compose/package-services.ts), and the office's own compose.yaml when it
// has one, as the compose project office-<name>. OpenCode runs on the host; `office up` also
// installs the office's tools, and packages' `up` functions, such as cron's timers, run last.
//
// `office up` runs the versions it last applied (the state folder's applied.json) and says what
// office.yaml has moved to since; `office up --upgrade` applies those, after backing up what the
// upgrade migrates. Neither ever runs an older Executor than the office has run.
import { Cause, Console, Effect, Exit } from "effect";
import { Command, Flag } from "effect/cli";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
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

/** The pins the containers run: the last applied, else what office.yaml asks for, else the tool's defaults. */
export function runningPins(office: Office): Lock {
  const applied = readApplied(office);

  if (applied !== undefined) return applied.pins;

  try {
    return wantedPins(office);
  } catch {
    return defaultPins;
  }
}

function environment(office: Office, pins: Lock): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...serviceSettings(office),
    // Default provenance changes cached builds' image IDs, making Compose recreate unchanged services.
    BUILDX_NO_DEFAULT_ATTESTATIONS: process.env.BUILDX_NO_DEFAULT_ATTESTATIONS ?? "1",
    // The caller's own profiles don't apply to the office's project.
    COMPOSE_PROFILES: "",
    OFFICE_NAME: office.name,
    OFFICE_DIR: office.dir,
    OFFICE_STATE: office.state,
    OFFICE_EXECUTOR_IMAGE: executorImage(pins.executor),
    // OpenCode as the office's containers reach it, such as a dashboard's API.
    OFFICE_OPENCODE_URL: office.opencode.containerUrl,
  };
}

type ComposeOptions = { capture?: boolean; pins?: Lock };

/** Runs `docker compose` for the office; with `capture`, returns its output instead of printing it. */
export function compose(office: Office, args: string[], { capture = false, pins = runningPins(office) }: ComposeOptions = {}): string {
  return (
    execFileSync("docker", composeArguments(office, args), {
      env: environment(office, pins),
      encoding: "utf8",
      stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
    }) ?? ""
  ).trim();
}

/**
 * `docker compose` for the office without blocking, its output to the running stage (Compose's
 * progress goes to a taskLog on a terminal, and is kept back without one unless it fails).
 */
async function composeStreamed(office: Office, args: string[], { pins = runningPins(office) }: Omit<ComposeOptions, "capture"> = {}): Promise<void> {
  await streamChecked("docker", composeArguments(office, args), { env: environment(office, pins) });
}

/** The `docker compose` arguments for the office: its project and files, in the order Compose merges them, then `args`. */
export function composeArguments(office: Office, args: string[]): string[] {
  const files = ["-f", unpackedCompose()];

  // After the tool's file, so they can't change executor, and before the office's own, which can
  // override a package's service.
  for (const file of serviceFiles(office)) files.push("-f", file);

  if (existsSync(join(office.dir, "compose.yaml"))) files.push("-f", join(office.dir, "compose.yaml"));

  return ["compose", "-p", `office-${office.name}`, ...files, ...args];
}

/** Requires the OpenCode server's password, which only the user can put in the office's state. */
function prepareState(office: Office): void {
  const secrets = join(office.state, "secrets.env");

  if (readEnvFile(secrets).OPENCODE_PASSWORD === undefined) {
    throw new OfficeError(`office needs the password of the OpenCode server at ${office.opencode.url} as OPENCODE_PASSWORD in ${secrets}. For the OpenCode background service:
  mkdir -p ${office.state} && (umask 077; echo "OPENCODE_PASSWORD=$(opencode service get password)" >> ${secrets})`);
  }
}

// The office package's plugin reads the office-executor MCP server's address (Executor's published
// loopback port) and token from these files. They are gitignored.
const executorFiles = { url: ".opencode/office-executor.url", token: ".opencode/office-executor.token" };

function writeExecutorFiles(office: Office): void {
  let executor;

  try {
    executor = connection(office);
  } catch {
    say("no Executor token yet, so sessions can't reach the office-executor MCP server; see README.md", "office: ");

    return;
  }

  writeFileSync(join(office.dir, executorFiles.url), `${executor.url}\n`);
  writeFileSync(join(office.dir, executorFiles.token), `${executor.token}\n`, { mode: 0o600 });
}

function removeExecutorFiles(office: Office): void {
  for (const file of Object.values(executorFiles)) rmSync(join(office.dir, file), { force: true });
}

/**
 * Runs `mise install` in `dir`, through sfw where it applies, its output to the running stage; a
 * failure must not keep the office from starting, so it is a warning with mise's last lines.
 */
async function miseInstall(office: Office, dir: string, trust: string[] = []): Promise<void> {
  progress(`installing tools with mise in ${dir}`);

  try {
    for (const config of trust) await streamChecked(hostTool("mise"), ["trust", "--quiet", config]);

    const { command, prefix, env } = miseInstallCommand(office, hostTool("mise"));

    await streamChecked(command, [...prefix, "install", "--quiet"], { cwd: dir, env });
  } catch (error) {
    const lines = error instanceof CommandFailed ? displayLines(`${error.result.stdout}\n${error.result.stderr}`).slice(-5) : [String(error)];

    warn(`mise install failed in ${dir}${lines.length > 0 ? `:\n${lines.join("\n")}` : ""}`, `office: mise install failed in ${dir}`);
  }
}

/**
 * Trusts and installs the office's mise.toml with the host's mise, then the office's machine-wide
 * files (the packages' fragments in .office/mise/ and machine.toml). Those
 * load only through their links in mise's global conf.d, which need no trust, and a
 * mise.toml in the office may pin the same tool at another version, so they install from the
 * filesystem root, where only global config applies; their postinstall hooks run there.
 */
async function installTools(office: Office): Promise<void> {
  const config = join(office.dir, "mise.toml");

  if (existsSync(config)) await miseInstall(office, office.dir, [config]);

  if (machineFiles(office).length === 0) return;

  if (claim(office).kind !== "ours") {
    say(`machine.toml and the packages' setup in .office/mise/ aren't linked into ${globalConfD()}, so they apply nowhere and nothing installs them; run office setup (unattended: office setup --manage-machine), then office sync and office up`, "office: ");

    return;
  }

  await miseInstall(office, "/");
}

/** Runs docker without blocking, its output (such as BuildKit's plain progress) to the running stage. */
async function docker(args: string[]): Promise<void> {
  await streamChecked("docker", args);
}

/** The image that runs the backups of Docker volumes. */
const backupImage = "debian:13-slim@sha256:a72b4433de1cf7d6bae0c4cee74d0547f58601a643b3375f070c51600d63b6b2";

function stamp(): string {
  return new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
}

/** Writes a Docker volume as the tarball `file` in the backups folder `dir`, owned by the user; returns its path. */
async function backUpVolume(dir: string, volume: string, file: string): Promise<string> {
  progress(`backing up the volume ${volume}`);
  await docker(["run", "--rm", "-v", `${volume}:/data:ro`, "-v", `${dir}:/backup`, backupImage, "sh", "-c", `tar -czf /backup/${file} -C /data . && chown ${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0} /backup/${file}`]);

  return join(dir, file);
}

/** The Docker CLI doesn't distinguish a missing volume from denied access by exit code.
 * Require its exact name before mounting it for backup; never turn lookup failure into a skip. */
function requireBackupVolume(volume: string): void {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(volume)) throw new OfficeError("package volume backup requires a resolved Docker volume name");

  const result = spawnSync("docker", ["volume", "inspect", "--format", "{{.Name}}", volume], {
    encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 30_000,
  });

  if (result.status === 0 && !result.error && result.stdout.replace(/\r?\n$/, "") === volume) return;

  const status = result.status === 0 ? "unexpected name" : result.status === null ? "did not complete" : `exit ${result.status}`;

  throw new OfficeError(`docker volume inspect ${volume}: ${status}; upgrade stopped. Verify the old volume and access in the current Docker context before retrying.`);
}

/**
 * Stops the services of each package whose compose file an upgrade replaces and backs up the named
 * volumes its applied file declares. If any cannot be verified, keep the applied definition.
 * Returns where each went.
 */
async function backUpPackages(office: Office, upgraded: UpgradedServices[]): Promise<string[]> {
  const dir = join(office.state, "backups");
  const written: string[] = [];

  for (const item of upgraded) {
    if (item.services.length > 0) await composeStreamed(office, ["stop", ...item.services]);

    for (const volume of item.volumes) {
      requireBackupVolume(volume);

      mkdirSync(dir, { recursive: true });
      written.push(await backUpVolume(dir, volume, `${stamp()}-package-${item.name}-${volume}.tar.gz`));
    }
  }

  return written;
}

/**
 * Backs up what an upgrade migrates, with the containers stopped so the files are consistent:
 * Executor's data volume as a tarball. Returns where each went.
 */
async function backUp(office: Office, tools: Set<string>, from: Lock): Promise<string[]> {
  const dir = join(office.state, "backups");
  const written: string[] = [];

  mkdirSync(dir, { recursive: true });

  if (tools.has("executor")) {
    await composeStreamed(office, ["stop", "executor"], { pins: from });
    written.push(await backUpVolume(dir, `office-${office.name}_executor-data`, `${stamp()}-executor-${from.executor.version}.tar.gz`));
  }

  return written;
}

/** Refuses an older Executor than the office has run: its data migrates forward only. */
function guardDowngrade(office: Office, pins: Lock): void {
  const highest = readApplied(office)?.highest.executor;

  if (highest !== undefined && compareVersions(pins.executor.version, highest) < 0) {
    throw new OfficeError(`refusing executor ${pins.executor.version}: this office has run ${highest}, and its data can't go back to an older version. Set ${highest} or newer in office.yaml and run office pin`);
  }
}

async function waitForExecutor(): Promise<boolean> {
  for (let attempt = 0; attempt < 60; attempt++) {
    const status = await fetch(`http://127.0.0.1:${ports().executor}/health`, { signal: AbortSignal.timeout(5_000) }).then(
      (response) => response.status,
      () => 0,
    );

    if (status === 200) return true;

    await Bun.sleep(2_000);
  }

  return false;
}

/**
 * Chooses the versions to run. Without `upgrade`: the last applied, saying what is pending. With
 * it, or on an office's first run: what office.yaml asks for.
 */
function choosePins(office: Office, upgrade: boolean) {
  const applied = readApplied(office);

  if (applied === undefined) return { pins: wantedPins(office), moved: [] };

  if (!upgrade) {
    try {
      const pending = changes(office, applied.pins, wantedPins(office));

      if (pending.length > 0) say(`running the applied versions; office up --upgrade applies ${pending.map((move) => describeMove(office, move)).join(", ")}`, "office: ");
    } catch (error) {
      say(`running the applied versions; ${error instanceof Error ? error.message : String(error)}`, "office: ");
    }

    return { pins: applied.pins, moved: [] };
  }

  const pins = wantedPins(office);

  return { pins, moved: changes(office, applied.pins, pins) };
}

/** Says what the shared tools' step said; a failure stops up, naming each line that failed. */
function sharedToolsOutcome({ ok, lines }: { ok: boolean; lines: string[] }): void {
  for (const line of lines) {
    if (!line.startsWith("FAILED")) say(line, "office: ");
  }

  if (!ok) throw new OfficeError(`the packages' shared tools stopped office up: ${lines.filter(line => line.startsWith("FAILED")).map(line => line.slice("FAILED ".length)).join("; ")}`);
}

/**
 * Starts the office's services; returns a one-line summary of what runs. Every selected package
 * is gathered first, and nothing starts unless all of them load: `gathered` is the gathering a
 * finishing reader already made; standalone, `up` gathers itself. Packages' `up` functions run last.
 */
export async function up(office: Office, { upgrade = false, gathered }: { upgrade?: boolean; gathered?: Gathered } = {}): Promise<string> {
  const packages = gathered ?? await gatherPackages(office);

  if (!packages.complete) throw new OfficeError(`packages didn't load, so nothing was started: ${problemLines(packages.problems).join("; ") || `not loaded: ${[...packages.unread].join(", ")}`}; fix them and run office sync, then office up`);
  const inventory = packages.inventory;
  const managed = office.opencode.managed !== undefined;

  if (managed) requireServerConsent(office);

  progress("checking secrets, state and versions");
  prepareSecrets(office);
  prepareState(office);
  // What the shared tools would refuse from this machine's files alone stops up before any service starts.
  sharedToolsOutcome(await precheckTools(office, packages, { upgrade }));
  // A destination office doesn't own, or a unit declaration it can't use, stops up the same way.
  precheckUnits(office, packages);

  if (managed) {
    planServer(office);
    await serverIncumbent(office, upgrade);
  }

  removeUnwantedServer(office);

  const { pins, moved } = choosePins(office, upgrade);
  const applied = readApplied(office);
  const from = applied?.pins;

  guardDowngrade(office, pins);

  const services = await preparePackageServices(office, upgrade, inventory);

  if (upgrade) {
    const what = [...moved.map((move) => `${move.tool} ${move.from} → ${move.to}`), ...services.upgraded.map((item) => `package ${item.name}'s ${packageComposeFile}`)];

    say(what.length === 0 ? "nothing to upgrade" : `upgrading ${what.join(", ")}`, "office: ");

    if (moved.length > 0 && from !== undefined) {
      for (const path of await backUp(office, new Set(moved.map((move) => move.tool)), from)) say(`backed up to ${path}`, "office: ");
    }

    for (const path of await backUpPackages(office, services.upgraded)) say(`backed up to ${path}`, "office: ");
  }

  // What the services of a package that stops created themselves goes with them, as on office down.
  const finishSweep = sweepSpawned(services.apply(), "removing what stopped packages' services created");

  progress("starting the containers");
  await composeStreamed(office, ["up", "-d", "--build", "--remove-orphans"], { pins });
  finishSweep();
  writeExecutorFiles(office);

  // Before the tools, so their installs go through it.
  progress("installing Socket Firewall");

  for (const line of await installSfw(office, pins.sfw)) say(line);

  // The packages' shared tools: plain up installs what is missing and holds the rest; --upgrade
  // stages every change first. A refusal or failed stage switches nothing and stops up here,
  // after recording the versions the containers now run: mise's own install, whose postinstall
  // hooks run the packages' installers with the applied bun first on PATH, the host's timers,
  // the managed server and the packages' up hooks would depend on the tools.
  progress("installing the packages' shared tools");
  const tools = await reconcileTools(office, packages, { upgrade });

  if (!tools.ok) writeApplied(office, pins);
  sharedToolsOutcome(tools);

  await installTools(office);
  const failedPostinstalls = await runToolPostinstalls(office, packages.packages);

  // The containers run these pins now, whatever the packages' units do next.
  writeApplied(office, pins);
  const units = await reconcileUnits(office, packages, { upgrade });

  for (const line of units.lines) say(line, "office: ");

  for (const line of units.pending) say(`pending: ${line}`, "office: ");

  if (units.failed.length > 0) throw new OfficeError(`packages' user units: ${units.failed.join("; ")}; office up stopped there, before ${managed ? "the managed OpenCode server and " : ""}the packages' up functions`);

  if (managed) {
    progress("starting the managed OpenCode server");

    // Tools installed above can change the resolved path of the office's gh or SOPS.
    const plan = planServer(office);

    await startServer(office, plan, upgrade, writeServerUnit(office, plan, { upgrade }));
  }

  for await (const result of runPackageHooks(office, packages, { phase: "up", toolPostinstallFailed: name => failedPostinstalls.has(name), starting: name => progress(`running package ${name}'s up`) })) {
    if (!result.ok) throw new OfficeError(result.problem);

    for (const line of result.lines) say(line);
  }

  const packaged = serviceFiles(office).length;
  const executor = `Executor${packaged > 0 ? ` and the services of ${packaged} ${packaged === 1 ? "package" : "packages"}` : ""}`;

  return `${executor} running; OpenCode ${managed ? "served by this machine's managed service" : `at ${office.opencode.url}, which office doesn't manage`}`;
}

/** Setup starts only Executor until its local token exists; OpenCode then starts once. */
export async function startExecutor(office: Office): Promise<void> {
  prepareSecrets(office, { allowMissingOwner: true });
  prepareState(office);

  const { pins } = choosePins(office, false);

  guardDowngrade(office, pins);
  progress("starting Executor");
  await composeStreamed(office, ["up", "-d", "executor"], { pins });
  progress("waiting for Executor to answer");

  if (!(await waitForExecutor())) throw new OfficeError("Executor didn't become ready; fix its startup and rerun office setup");
}

export function releaseMachine(office: Office) {
  return releaseOwnedMachine(office, machineReconciliation);
}

/**
 * Stops the office's containers; packages' `down` functions, such as cron's removing its timers,
 * ran before. What packages'
 * services created themselves (their spawns labels) goes too: its containers first, since one
 * attached to the office's network keeps Compose from removing it, then its networks.
 */
export function down(office: Office): void {
  let refused: unknown;

  try {
    for (const line of removeUnits(office)) say(line, "office: ");
  } catch (error) {
    refused = error;
  }

  markServerStopped(office);

  // A unit office refuses to remove fails down, after the managed server it was asked to stop stops.
  if (refused !== undefined) {
    stopRecordedServer(office);
    throw refused;
  }

  stopRecordedServer(office);

  const finishSweep = sweepSpawned([...appliedSpawns(office).values()], "removing what packages' services created");

  try {
    compose(office, ["down"]);
  } finally {
    finishSweep();
  }

  removeExecutorFiles(office);
}

export const upCommand = Command.make(
  "up",
  { upgrade: Flag.Boolean("upgrade").pipe(Flag.withoutNegation, Flag.withDescription("apply office.yaml's newer versions; with managed host OpenCode, queue a restart or takeover"), Flag.withDefault(false)) },
  ({ upgrade }) => inReader(Effect.gen(function* () {
    const office = yield* commandOffice;

    yield* withReporter("up", office, reporter => Effect.gen(function* () {
      reporter.stage("Services", { key: "services" }).done(yield* plainPromise(() => up(office, { upgrade })));
      reporter.finish([]);
    }), { verbose: yield* VerboseFlag });
  })),
).pipe(
  Command.withDescription("start this office's containers, at the versions it last applied. With managed host OpenCode, up starts it"),
  Command.withGlobalFlags([OfficeFlag, VerboseFlag]),
);

function messageOf(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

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

  yield* plain(() => down(office));

  if (!packaged) {
    yield* Console.error("office: the office's own shutdown completed, but not every package's (above)");
    yield* exitStatus(1);
  }
})).pipe(
  Command.withDescription("stop this office's containers; with managed host OpenCode, down stops it"),
  Command.withGlobalFlags([OfficeFlag]),
);
