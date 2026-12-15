import { Clock, Effect, FileSystem, Option, Schema, Stream } from "effect";
import type { PlatformError } from "effect";
import { ChildProcess } from "effect/process";
import { join } from "node:path";

import { hostTool } from "../features/tools/host-tools.ts";
import { releaseMachine as releaseOwnedMachine } from "../features/machine/owned-files.ts";
import { machineReconciliation } from "../features/machine/plan.ts";
import { progress, say, streamChecked, warn } from "../report/index.ts";
import { displayLines } from "../report/reporter.ts";
import { publishedView } from "../gather.ts";
import type { Gathered } from "../gather.ts";
import { requireSharedPolicy, runtimeOffice } from "../runtime-policy.ts";
import { shutdownCompose } from "../features/recovery/compose.ts";
import { readCompose, recordCompose } from "../features/recovery/native.ts";
import { pendingHook } from "../loader/lifecycle/shutdown.ts";
import { requireResolutions } from "../resolutions.ts";
import type { Completed } from "../typed-publication/record.ts";
import { packageDigest } from "../typed-publication/stage.ts";
import { runPackageHooks } from "../lifecycle-inputs.ts";
import { OfficeError, readEnvFile, selectsPackage } from "../office.ts";
import type { Office } from "../office.ts";
import { planServer, serverIncumbent, startServer } from "../features/opencode/host-server.ts";
import { claim } from "../features/machine/record.ts";
import { globalConfD } from "../features/mise-integration/machine-files.ts";
import { installSfw, miseInstallCommand } from "../features/tools/firewall.ts";
import { applyMise } from "../features/tools/mise/pinned.ts";
import { removeUnwantedServer, requireServerConsent, writeServerUnit } from "../features/opencode/server-units.ts";
import { machineFiles } from "../features/mise-integration/delivery.ts";
import { packageComposeFile, serviceFiles, serviceSettings } from "../features/compose/services.ts";
import type { UpgradedServices } from "../features/compose/services.ts";
import { planPackageServices, preparePackageServices } from "../features/compose/package-services.ts";
import { sweepSpawned } from "../features/compose/package-spawns.ts";
import { precheckUnits, reconcileUnits } from "../features/systemd/units.ts";
import { changes, describeMove, readApplied, wantedPins, writeApplied } from "../features/tools/runtime-pins.ts";
import { compareVersions } from "../versions.ts";
import { precheckTools, reconcileTools } from "../features/tools/host.ts";
import { Mise, MiseFailed } from "../features/tools/mise/mise.ts";
import type { ToolOutcome } from "../features/tools/selection.ts";
import { runToolPostinstalls } from "../features/tools/postinstall.ts";
import { buildxNoDefaultAttestations } from "../lib/env.ts";

// Where office goes on past a step's failure, that failure, a defect included, is data.
const anyFailure = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, unknown, R> => effect.pipe(Effect.catchDefect(defect => Effect.fail(defect)));

function messageOf(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

/** A file or process failure as the one line the user sees, in the platform's words. */
const platformFailure = (error: PlatformError.PlatformError) => new OfficeError({ message: error.message });

/** The environment of `docker compose`, including this process's own. */
const environment = Effect.fnUntraced(function* (office: Office) {
  const env = {
    ...process.env,
    ...yield* serviceSettings(office),
    // Default provenance changes cached builds' image IDs, making Compose recreate unchanged services.
    BUILDX_NO_DEFAULT_ATTESTATIONS: yield* buildxNoDefaultAttestations,
    // The caller's own profiles don't apply to the office's project.
    COMPOSE_PROFILES: "",
    OFFICE_NAME: office.name,
    OFFICE_DIR: office.dir,
    OFFICE_STATE: office.state,
    OFFICE_OPENCODE_URL: office.opencode?.containerUrl,
  };

  if (office.opencode === undefined) {
    delete env.OFFICE_OPENCODE_URL;
  }

  return env;
});

type ComposeOptions = { capture?: boolean };

/**
 * Runs `docker compose` for the office; with `capture`, succeeds with its output instead of
 * printing it. Without, the child gets this terminal (stdin, stdout and stderr) and this process
 * group, so Ctrl+C reaches it as it does office. A failure reads as execFileSync's did: the command,
 * then what it printed on stderr.
 */
export const compose = Effect.fn("compose.compose")(function* (office: Office, args: Array<string>, { capture = false }: ComposeOptions = {}) {
  const files = yield* composeFiles(office, yield* serviceFiles(office));
  if (!files.length) {
    return "";
  }
  const env = yield* environment(office);
  const argv = composeArguments(office, files, args);

  const result = yield* Effect.scoped(Effect.gen(function* () {
    if (!capture) {
      const child = yield* ChildProcess.make("docker", argv, { env, detached: false, stdin: "inherit", stdout: "inherit", stderr: "inherit" });

      return { status: Number(yield* child.exitCode), stdout: "", stderr: "" };
    }

    const child = yield* ChildProcess.make("docker", argv, { env, detached: false, stdin: "ignore" });
    const [stdout, stderr, status] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode], { concurrency: "unbounded" });

    return { status: Number(status), stdout, stderr };
  })).pipe(Effect.mapError(platformFailure));

  if (result.status !== 0) {
    return yield* new OfficeError({ message: `Command failed: docker ${argv.join(" ")}${result.stderr === "" ? "" : `\n${result.stderr}`}` });
  }

  return result.stdout.trim();
});

/**
 * `docker compose` for the office without blocking, its output to the running stage (Compose's
 * progress goes to a taskLog on a terminal, and is kept back without one unless it fails).
 */
const composeStreamed = Effect.fnUntraced(function* (office: Office, args: Array<string>, { files, record }: { record?: boolean; files?: ReadonlyArray<string> } = {}) {
  const paths = files ?? (yield* composeFiles(office, yield* serviceFiles(office)));
  if (!paths.length) {
    return;
  }
  const env = yield* environment(office);
  if (record) {
    yield* recordCompose(office, paths, { url: env.OFFICE_OPENCODE_URL });
  }
  yield* streamChecked("docker", composeArguments(office, paths, args), { env });
});

export const composeFiles = Effect.fn("compose.composeFiles")(function* (office: Office, packages: ReadonlyArray<string>) {
  const owner = join(office.dir, "compose.yaml");
  const files = [...packages];
  if (yield* (yield* FileSystem.FileSystem).exists(owner)) {
    files.push(owner);
  }
  return files;
}, Effect.catchTag("PlatformError", error => Effect.fail(platformFailure(error))));

function composeArguments(office: Office, files: ReadonlyArray<string>, args: ReadonlyArray<string>) {
  return ["compose", "-p", `office-${office.name}`, "--project-directory", office.dir, ...files.flatMap(file => ["-f", file]), ...args];
}

const stopRecordedCompose = Effect.fnUntraced(function* (office: Office) {
  const record = yield* readCompose(office.dir);
  if (record) {
    yield* shutdownCompose(record);
  }
});

export const startCompose = Effect.fn("compose.startCompose")(function* (
  office: Office, files: ReadonlyArray<string>, apply: Effect.Success<ReturnType<typeof preparePackageServices>>["apply"],
) {
  if (!files.length) {
    yield* stopRecordedCompose(office);
    yield* apply;
    return;
  }
  const spawns = yield* apply;
  const finishSweep = yield* sweepSpawned(spawns, "removing what stopped packages' services created");
  yield* progress("starting the containers");
  yield* composeStreamed(office, ["up", "-d", "--build", "--remove-orphans"], { files, record: true });
  yield* finishSweep;
});

/** Requires the OpenCode server's password, which only the user can put in the office's state. */
const prepareState = Effect.fnUntraced(function* (office: Office) {
  const secrets = join(office.state, "secrets.env");

  if (office.opencode !== undefined && (yield* readEnvFile(secrets)).OPENCODE_PASSWORD === undefined) {
    return yield* new OfficeError({ message: `office needs the password of the OpenCode server at ${office.opencode.url} as OPENCODE_PASSWORD in ${secrets}. For the OpenCode background service:
  mkdir -p ${office.state} && (umask 077; echo "OPENCODE_PASSWORD=$(opencode service get password)" >> ${secrets})` });
  }
});

/**
 * Runs `mise install` in `dir`, through sfw where it applies, its output to the running stage; a
 * failure must not keep the office from starting, so it is a warning with mise's last lines.
 */
const miseInstall = Effect.fnUntraced(function* (office: Office, dir: string, trust: Array<string> = []) {
  yield* progress(`installing tools with mise in ${dir}`);

  yield* anyFailure(Effect.gen(function* () {
    const service = yield* Mise;

    for (const config of trust) {
      yield* service.trust(yield* hostTool("mise"), config);
    }

    yield* service.installConfig(yield* miseInstallCommand(office, yield* hostTool("mise")), dir);
  })).pipe(Effect.catch(error => {
    const lines = Schema.is(MiseFailed)(error) ? displayLines(`${error.stdout}\n${error.stderr}`).slice(-5) : [messageOf(error)];

    return warn(`mise install failed in ${dir}${lines.length > 0 ? `:\n${lines.join("\n")}` : ""}`, `office: mise install failed in ${dir}`);
  }));
});

/**
 * Trusts and installs the office's mise.toml with the host's mise, then the office's machine-wide
 * files (the packages' fragments in .office/mise/ and machine.mise.toml). Those
 * load only through their links in mise's global conf.d, which need no trust, and a
 * mise.toml in the office may pin the same tool at another version, so they install from the
 * filesystem root, where only global config applies; their postinstall hooks run there.
 */
const installTools = Effect.fnUntraced(function* (office: Office) {
  const fs = yield* FileSystem.FileSystem;
  const config = join(office.dir, "mise.toml");

  if (yield* fs.exists(config).pipe(Effect.orElseSucceed(() => false))) {
    yield* miseInstall(office, office.dir, [config]);
  }

  if (!selectsPackage(office, "mise-integration") || (yield* machineFiles(office)).length === 0) {
    return;
  }

  if ((yield* claim(office)).kind !== "ours") {
    const confD = yield* globalConfD();

    return yield* say(`machine.mise.toml and the packages' setup in .office/mise/ aren't linked into ${confD}, so they apply nowhere and nothing installs them; run office setup (unattended: office setup --manage-machine), then office sync and office up`, "office: ");
  }

  yield* miseInstall(office, "/");
});

/** Runs docker without blocking, its output (such as BuildKit's plain progress) to the running stage. */
const docker = (args: Array<string>) => streamChecked("docker", args);

/** The image that runs the backups of Docker volumes. */
const backupImage = "debian:13-slim@sha256:a72b4433de1cf7d6bae0c4cee74d0547f58601a643b3375f070c51600d63b6b2";

const stamp = Effect.map(Clock.currentTimeMillis, (now) => new Date(now).toISOString().replaceAll(/[-:]/g, "").replace(/\.\d+Z$/, "Z"));

/** Writes a Docker volume as the tarball `file` in the backups folder `dir`, owned by the user; succeeds with its path. */
const backUpVolume = Effect.fnUntraced(function* (dir: string, volume: string, file: string) {
  yield* progress(`backing up the volume ${volume}`);
  yield* docker(["run", "--rm", "-v", `${volume}:/data:ro`, "-v", `${dir}:/backup`, backupImage, "sh", "-c", `tar -czf /backup/${file} -C /data . && chown ${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0} /backup/${file}`]);

  return join(dir, file);
});

/** The Docker CLI doesn't distinguish a missing volume from denied access by exit code.
 * Require its exact name before mounting it for backup; never turn lookup failure into a skip. */
const requireBackupVolume = Effect.fnUntraced(function* (volume: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(volume)) {
    return yield* new OfficeError({ message: "package volume backup requires a resolved Docker volume name" });
  }

  // Undefined when docker didn't start or didn't finish within 30 seconds.
  const result = yield* Effect.scoped(Effect.gen(function* () {
    const child = yield* ChildProcess.make("docker", ["volume", "inspect", "--format", "{{.Name}}", volume], { detached: false, stdin: "ignore", stderr: "ignore" });
    const [stdout, status] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode], { concurrency: "unbounded" });

    return { status: Number(status), stdout };
  })).pipe(Effect.timeoutOption("30 seconds"), Effect.map(Option.getOrUndefined), Effect.orElseSucceed(() => undefined));

  if (result?.status === 0 && result.stdout.replace(/\r?\n$/, "") === volume) {
    return;
  }

  const status = result === undefined ? "did not complete" : result.status === 0 ? "unexpected name" : `exit ${result.status}`;

  return yield* new OfficeError({ message: `docker volume inspect ${volume}: ${status}; upgrade stopped. Verify the old volume and access in the current Docker context before retrying.` });
});

/**
 * Stops the services of each package whose compose file an upgrade replaces and backs up the named
 * volumes its applied file declares. If any cannot be verified, keep the applied definition.
 * Succeeds with where each went.
 */
const backUpPackages = Effect.fnUntraced(function* (office: Office, upgraded: Array<UpgradedServices>) {
  const fs = yield* FileSystem.FileSystem;
  const dir = join(office.state, "backups");
  const written: Array<string> = [];

  for (const item of upgraded) {
    if (item.services.length > 0) {
      yield* composeStreamed(office, ["stop", ...item.services]);
    }

    for (const volume of item.volumes) {
      yield* requireBackupVolume(volume);

      yield* fs.makeDirectory(dir, { recursive: true }).pipe(Effect.mapError(platformFailure));
      written.push(yield* backUpVolume(dir, volume, `${yield* stamp}-package-${item.name}-${volume}.tar.gz`));
    }
  }

  return written;
});

/**
 * Chooses the versions to run. Without `upgrade`: the last applied, saying what is pending. With
 * it, or on an office's first run: what office.lock selects.
 */
const choosePins = Effect.fnUntraced(function* (office: Office, upgrade: boolean) {
  const applied = yield* readApplied(office);

  if (applied === undefined) {
    return { pins: yield* wantedPins(office), moved: [] };
  }

  if (!upgrade) {
    yield* anyFailure(Effect.gen(function* () {
      const wanted = yield* wantedPins(office);
      const pending = changes(office, applied.pins, wanted);

      if (pending.length > 0) {
        const described = pending.map(describeMove).join(", ");

        yield* say(`running the applied versions; office up --upgrade applies ${described}`, "office: ");
      }
    })).pipe(Effect.catch(error => say(`running the applied versions; ${messageOf(error)}`, "office: ")));

    return { pins: applied.pins, moved: [] };
  }

  const pins = yield* wantedPins(office);

  return { pins, moved: changes(office, applied.pins, pins) };
});

/** Says what the shared tools' step said; a failure stops up, naming each line that failed. */
const sharedToolsOutcome = Effect.fnUntraced(function* ({ lines, failures }: ToolOutcome) {
  for (const line of lines) {
    yield* say(line, "office: ");
  }

  if (failures.length > 0) {
    return yield* new OfficeError({ message: `the packages' shared tools stopped office up: ${failures.join("; ")}` });
  }
});

export const runUpHooks = Effect.fn("compose.runUpHooks")(function* (office: Office, packages: Gathered, failed: ReadonlySet<string>, record: Completed, upgrade: boolean, definitions?: ReadonlyMap<string, string>) {
  for (const item of packages.packages) {
    if (!item.manifest.up) {
      continue;
    }
    if (item.manifest.down) {
      yield* pendingHook(record, item.entry.name);
    }
    const hooks = runPackageHooks(office, { entries: packages.entries, packages: [item] }, {
      phase: "up", upgrade, compose: definitions?.get(item.entry.name), toolPostinstallFailed: name => failed.has(name), starting: name => progress(`running package ${name}'s up`),
    });
    yield* Stream.runForEach(hooks, result => result.ok ? Effect.forEach(result.lines, line => say(line), { discard: true }) : Effect.fail(new OfficeError({ message: result.problem })));
  }
});

export const deliveredPackages = Effect.fn("compose.deliveredPackages")(function* (record: Completed, gathered: Gathered) {
  if (!gathered.complete || record.packages.length !== gathered.packages.length ||
      record.packages.some((binding, index) => binding.id !== gathered.packages[index].entry.name)) {
    return yield* new OfficeError({ message: "Package selection differs from the completed application; run office sync" });
  }
  const packages = publishedView(record.office, gathered);
  for (const { entry, dir } of packages.packages) {
    const digest = record.deliveries[entry.name];
    const actual = yield* packageDigest(dir).pipe(Effect.mapError(error => new OfficeError({ message: `package ${entry.name}: ${error.message}; repair delivery and run office sync` })));
    if (!digest || actual !== digest) {
      return yield* new OfficeError({ message: `package ${entry.name}: delivery missing or changed; run office sync` });
    }
  }
  packages.entries = registry => gathered.entries(registry).map(row => ({ ...row, folder: row.root }));
  return packages;
});

export const prepareAppliedUp = Effect.fn("compose.prepareAppliedUp")(function* (record: Completed, gathered: Gathered, upgrade: boolean = false) {
  const packages = yield* deliveredPackages(record, gathered);
  const plan = yield* planPackageServices(record.office, upgrade, packages);
  yield* requireResolutions(record.office, packages, "up", plan.active);
  return { office: yield* runtimeOffice(record.office), packages, plan, record, upgrade };
});

/** Start only the verified delivery of a completed application. Package hooks run last. */
export const up = Effect.fn("compose.up")(function* (source: Office, { upgrade = false, gathered, appliedRecord: record }: { upgrade?: boolean; gathered: Gathered; appliedRecord: Completed }) {
  return yield* startPreparedUp(source, yield* prepareAppliedUp(record, gathered, upgrade));
});

export type PreparedUp = Effect.Success<ReturnType<typeof prepareAppliedUp>>;

export const startPreparedUp = Effect.fn("compose.startPreparedUp")(function* (source: Office, { office, packages, plan, record, upgrade }: PreparedUp) {
  yield* requireSharedPolicy(source, record, packages.packages);
  const managed = office.opencode !== undefined;

  if (managed) {
    yield* requireServerConsent(office);
  }

  yield* progress("checking secrets, state and versions");
  yield* prepareState(office);
  // What the shared tools would refuse from this machine's files alone stops up before any service starts.
  yield* sharedToolsOutcome(yield* precheckTools(office, packages, { upgrade }));
  // A destination office doesn't own, or a unit declaration it can't use, stops up the same way.
  yield* precheckUnits(office, packages);

  if (managed) {
    yield* planServer(office);
    yield* serverIncumbent(office, upgrade);
  }

  yield* removeUnwantedServer(office);

  const runtime = selectsPackage(office, "tools") ? yield* choosePins(office, upgrade) : undefined;
  const moved = runtime?.moved ?? [];
  const services = yield* preparePackageServices(office, upgrade, packages, plan);

  if (upgrade) {
    const down = moved.filter((move) => compareVersions(move.to, move.from) < 0);
    const what = [...moved.filter((move) => !down.includes(move)).map(describeMove), ...services.upgraded.map((item) => `package ${item.name}'s ${packageComposeFile}`)];
    const said = [...what.length > 0 ? [`upgrading ${what.join(", ")}`] : [], ...down.length > 0 ? [`downgrading ${down.map(describeMove).join(", ")}`] : []];

    yield* say(said.length === 0 ? "nothing to upgrade" : said.join("; "), "office: ");
    const mise = moved.find((move) => move.tool === "mise");

    // Before anything stops: a mise that can't be installed leaves the office running as it was.
    if (mise && runtime) {
      for (const line of yield* applyMise(office, mise.from, runtime.pins.mise)) {
        yield* say(line, "office: ");
      }
    }

    for (const path of yield* backUpPackages(office, services.upgraded)) {
      yield* say(`backed up to ${path}`, "office: ");
    }
  }

  const files = yield* composeFiles(office, services.files);
  yield* startCompose(office, files, services.apply);

  if (runtime) {
    const { pins } = runtime;
    // Before the tools, so their installs go through it.
    yield* progress("installing Socket Firewall");

    for (const line of yield* installSfw(office, pins.sfw)) {
      yield* say(line);
    }

    // The packages' shared tools: plain up installs what is missing and holds the rest; --upgrade
    // stages every change first. A refusal or failed stage switches nothing and stops up here,
    // after recording the applied runtime pins: mise's own install, whose postinstall
    // hooks run the packages' installers with the applied bun first on PATH, the host's timers,
    // the managed server and the packages' up hooks would depend on the tools.
    yield* progress("installing the packages' shared tools");
    const tools = yield* reconcileTools(office, packages, { upgrade });

    if (tools.failures.length > 0) {
      yield* writeApplied(office, pins);
    }
    yield* sharedToolsOutcome(tools);
  }
  yield* installTools(office);
  const failedPostinstalls = yield* runToolPostinstalls(office, packages.packages);
  if (runtime) {
    yield* writeApplied(office, runtime.pins);
  }
  const units = yield* reconcileUnits(office, packages, { upgrade });

  for (const line of units.lines) {
    yield* say(line, "office: ");
  }

  for (const line of units.pending) {
    yield* say(`pending: ${line}`, "office: ");
  }

  if (units.failed.length > 0) {
    return yield* new OfficeError({ message: `packages' user units: ${units.failed.join("; ")}; office up stopped there, before ${managed ? "the managed OpenCode server and " : ""}the packages' up functions` });
  }

  if (managed) {
    yield* progress("starting the managed OpenCode server");

    // Tools installed above can change the resolved path of the office's gh or SOPS.
    const plan = yield* planServer(office);
    const written = yield* writeServerUnit(office, plan, { upgrade });

    yield* startServer(office, plan, upgrade, written);
  }

  yield* runUpHooks(office, packages, failedPostinstalls, record, upgrade, plan.active);

  const summary = `${files.length ? "containers running" : "no containers"}; ${managed ? "OpenCode served by this machine's managed service" : "no OpenCode server"}`;
  return { summary, office, packages };
});

/** Removes every file the office wrote on this machine, and its consent; succeeds with what changed. */
export const releaseMachine = Effect.fn("compose.releaseMachine")(function* (office: Office) {
  return yield* releaseOwnedMachine(office, yield* machineReconciliation);
});
