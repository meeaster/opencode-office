import { dirname, join } from "node:path";

import { machineFolders } from "../features/machine/paths.ts";
import { applyAgentServerVersion, inManagedServer, updatePeer } from "../features/opencode/host-server.ts";
import { recordedUpgradeLaunch } from "../features/opencode/server-units.ts";
import { OfficeError } from "../office.ts";
import type { Office } from "../office.ts";
import { Console, Deferred, Effect, Option, Stream } from "effect";
import type { PlatformError } from "effect";
import { Command } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { commandOffice, exitStatus, inReader, OfficeFlag } from "./invocation.ts";
import { managedAgentEnvironment } from "../schema.ts";
import { behindSfwVariable, passedOn } from "../lib/env.ts";
import { compareVersions } from "../versions.ts";

export const opencodeUpgradeJob = "package.opencode.upgrade";

/** A file or process failure as the one line the job reports. */
function officeFailure<A, R>(effect: Effect.Effect<A, PlatformError.PlatformError, R>): Effect.Effect<A, OfficeError, R> {
  return Effect.mapError(effect, (error) => new OfficeError({ message: error.message }));
}

/** A step of the upgrade whose every failure the job reports. */
function attempt<A, R>(run: Effect.Effect<A, OfficeError, R>) {
  return run.pipe(Effect.catchDefect((error) => Effect.fail(new OfficeError({ message: error instanceof Error ? error.message : "unknown error" }))));
}

// Hold an OS lease across the upgrade and verification. The kernel releases it even if the
// timer is stopped, and it is machine-wide because the install belongs to the host profile.
const withUpgradeLock = Effect.fnUntraced(function* <E, R>(run: Effect.Effect<number, E, R>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const lock = join((yield* machineFolders).machineDir, "upgrade-opencode.lock");
  // The lease lasts until its standard input closes.
  const release = yield* Deferred.make<void>();

  const command = ChildProcess.make("/usr/bin/flock", ["--nonblock", "--conflict-exit-code", "75", lock, "/bin/sh", "-c", "printf .; /usr/bin/cat >/dev/null"], {
    detached: false, stdin: Stream.fromEffectDrain(Deferred.await(release)), stdout: "pipe", stderr: "inherit",
  });

  return yield* Effect.scoped(Effect.gen(function* () {
    const lease = yield* spawner.spawn(command).pipe(officeFailure);

    if (Option.isNone(yield* Stream.runHead(lease.stdout).pipe(officeFailure))) {
      if ((yield* lease.exitCode.pipe(officeFailure)) === 75) {
        yield* Console.log("office: the OpenCode upgrade is already running");

        return 0;
      }

      return yield* new OfficeError({ message: "could not acquire the OpenCode upgrade lock" });
    }

    return yield* run.pipe(Effect.ensuring(Deferred.succeed(release, undefined).pipe(Effect.andThen(lease.exitCode), Effect.ignore)));
  }));
});

const inherited = ["HOME", "PATH", "LANG", "LC_ALL", "USER", "LOGNAME", "TMPDIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR",
  "MISE_CONFIG_DIR", "MISE_DATA_DIR", "MISE_STATE_DIR", "MISE_CACHE_DIR"];

/** The variables the upgrade runs with: these alone, none of the caller's others. */
const upgradeEnvironment = Effect.gen(function* () {
  // The upgrade doesn't need provider secrets or caller proxy settings (notably NO_PROXY).
  return { ...managedAgentEnvironment, CI: "1", ...yield* passedOn(inherited) };
});

const executeUpgrade = Effect.fnUntraced(function* (envFile: string, programDir: string, command: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const env = { ...(yield* upgradeEnvironment), [behindSfwVariable]: "1" };

  const script = '. "$1"; unset HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY http_proxy https_proxy all_proxy no_proxy; PATH=$2:$PATH; export PATH; shift 2; exec "$@"';
  // Not detached: an upgrade run from a terminal stops with it.
  const child = ChildProcess.make("/bin/sh", ["-ec", script, "sh", envFile, programDir, ...command], { cwd: "/", env, detached: false, stdin: "ignore", stdout: "inherit", stderr: "inherit" });
  const code = yield* Effect.scoped(Effect.flatMap(spawner.spawn(child), (handle) => handle.exitCode)).pipe(officeFailure);

  if (code !== 0) {
    return yield* new OfficeError({ message: `native updater exited ${code}` });
  }
});

const openCodeVersion = Effect.fnUntraced(function* (program: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const command = ChildProcess.make(program, ["--version"], { cwd: "/", env: yield* upgradeEnvironment, detached: false, stdin: "ignore", stdout: "pipe", stderr: "ignore" });

  const [out, code] = yield* Effect.scoped(Effect.gen(function* () {
    const child = yield* spawner.spawn(command);

    return yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode], { concurrency: "unbounded" });
  })).pipe(
    officeFailure,
    Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.fail(new OfficeError({ message: `${program} --version did not answer within 10s` })) }),
  );

  if (code !== 0) {
    return yield* new OfficeError({ message: `${program} --version exited ${code}` });
  }

  const version = /^(?:opencode )?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)$/i.exec(out.trim())?.[1];

  if (version === undefined) {
    return yield* new OfficeError({ message: "the installed OpenCode did not report a release version" });
  }

  return version;
});

/** Manual and timer invocations enter the same locked narrow operation. */
export const upgradeManagedOpenCode = Effect.fn("opencode-upgrade.run")(function* (office: Office) {
  if (office.opencode === undefined) {
    yield* Console.log("office: this office has no OpenCode server; nothing to upgrade");
    return 0;
  }

  if (process.platform !== "linux") {
    return yield* new OfficeError({ message: "OpenCode upgrades require a managed Linux host" });
  }

  if (yield* inManagedServer(office)) {
    return yield* new OfficeError({ message: `run office cron run ${opencodeUpgradeJob} from a separate terminal, not one owned by the managed server` });
  }

  return yield* withUpgradeLock(Effect.gen(function* () {
    const launch = yield* recordedUpgradeLaunch(office);

    if ((yield* updatePeer(office)) === undefined) {
      yield* Console.log("office: managed OpenCode is stopped; nothing to upgrade");

      return 0;
    }

    // A server that stopped meanwhile is left alone: nothing more to upgrade.
    const upgrade = Effect.gen(function* () {
      if (launch.sfw === undefined) {
        return yield* new OfficeError({ message: "recorded Socket Firewall is unavailable; OpenCode is not upgraded without screening" });
      }

      if (launch.program !== join((yield* machineFolders).opencodeBin, "opencode")) {
        return yield* new OfficeError({ message: "OpenCode needs its native ~/.opencode/bin/opencode launcher for unattended updates" });
      }

      if (!(yield* attempt(updatePeer(office)))) {
        return;
      }

      yield* Console.log("office: running sfw opencode upgrade");
      yield* executeUpgrade(launch.env, dirname(launch.program), [launch.sfw, "opencode", "upgrade"]);

      const installed = yield* openCodeVersion(launch.program);
      const peer = yield* attempt(updatePeer(office));

      if (peer === undefined) {
        return;
      }

      if (compareVersions(installed, peer.version) < 0) {
        return yield* new OfficeError({ message: `installed OpenCode ${installed} is older than the running ${peer.version}; leaving the server alone` });
      }

      if (!peer.owned || peer.version !== installed) {
        yield* attempt(applyAgentServerVersion(office, launch.program, installed, peer));
      } else {
        yield* Console.log(`office: managed OpenCode ${installed} is already current at PID ${peer.pid}`);
      }
    });

    return yield* upgrade.pipe(Effect.as(0), Effect.catch((error) => Console.error(`office: OpenCode update failed: ${error.message}`).pipe(Effect.as(1))));
  }));
});

/** The managed server's OpenCode upgrade job, which the job's unit runs; not for people, so not in help. */
export const opencodeUpgradeCommand = Command.make("host-opencode-upgrade", {}, () => inReader(Effect.gen(function* () {
  const office = yield* commandOffice;

  yield* exitStatus(yield* upgradeManagedOpenCode(office));
}))).pipe(Command.unlisted, Command.withGlobalFlags([OfficeFlag]));
