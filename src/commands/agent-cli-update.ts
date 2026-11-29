import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { machineDir, opencodeBin } from "../features/machine/paths.ts";
import { applyAgentServerVersion, inManagedServer, updatePeer } from "../features/opencode/host-server.ts";
import { recordedAgentUpdate } from "../features/opencode/server-units.ts";
import { type Office, OfficeError } from "../office.ts";
import { Config, Console, Deferred, Effect, FileSystem, Option, type PlatformError, Stream } from "effect";
import { Command } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as HttpClient from "effect/http/HttpClient";
import { httpClient } from "../lib/http.ts";
import { plain } from "../lib/plain.ts";
import { commandOffice, exitStatus, inReader, OfficeFlag } from "./invocation.ts";
import { managedAgentEnvironment } from "../schema.ts";
import { behindSfwVariable } from "../features/tools/sfw.ts";
import { compareVersions } from "../versions.ts";

export const agentUpdateJob = "package.office.update-agent-clis";

/** A file or process failure as the one line the job reports. */
function officeFailure<A, R>(effect: Effect.Effect<A, PlatformError.PlatformError, R>): Effect.Effect<A, OfficeError, R> {
  return Effect.mapError(effect, (error) => new OfficeError({ message: error.message }));
}

/** A step of an update whose every failure the job reports, going on with the next update. */
function attempt<A, R>(run: Effect.Effect<A, OfficeError, R>) {
  return run.pipe(Effect.catchDefect((error) => Effect.fail(new OfficeError({ message: error instanceof Error ? error.message : "unknown error" }))));
}

// Hold an OS lease across both upgrades and verification. The kernel releases it even if the
// timer is stopped, and it is machine-wide because the two installs belong to the host profile.
const withUpdateLock = Effect.fnUntraced(function* <E, R>(run: Effect.Effect<number, E, R>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const lock = join(yield* plain(() => machineDir()), "update-agent-clis.lock");
  // The lease lasts until its standard input closes.
  const release = yield* Deferred.make<void>();

  const command = ChildProcess.make("/usr/bin/flock", ["--nonblock", "--conflict-exit-code", "75", lock, "/bin/sh", "-c", "printf .; /usr/bin/cat >/dev/null"], {
    detached: false, stdin: Stream.fromEffectDrain(Deferred.await(release)), stdout: "pipe", stderr: "inherit",
  });

  return yield* Effect.scoped(Effect.gen(function* () {
    const lease = yield* spawner.spawn(command).pipe(officeFailure);

    if (Option.isNone(yield* Stream.runHead(lease.stdout).pipe(officeFailure))) {
      if ((yield* lease.exitCode.pipe(officeFailure)) === 75) {
        yield* Console.log("office: agent CLI update is already running");

        return 0;
      }

      return yield* new OfficeError({ message: "could not acquire the agent CLI update lock" });
    }

    return yield* run.pipe(Effect.ensuring(Deferred.succeed(release, undefined).pipe(Effect.andThen(lease.exitCode), Effect.ignore)));
  }));
});

const home = Config.String("HOME").pipe(Config.withDefault(homedir()));

/** A folder an environment variable names, or `fallback` when it is unset or empty. */
const folderFrom = (name: string, fallback: string) => Config.String(name).pipe(Config.withDefault(""), Config.map((value) => value || fallback));

/** The real path of `path`, or undefined when it or a folder on the way is missing. */
const realPath = (path: string) => Effect.flatMap(FileSystem.FileSystem, (fs) => fs.realPath(path).pipe(Effect.orElseSucceed(() => undefined)));

const nativeClaude = Effect.gen(function* () {
  const path = join(yield* home, ".local/bin/claude");
  const versions = join(yield* folderFrom("XDG_DATA_HOME", join(yield* home, ".local/share")), "claude/versions");
  const launcher = yield* realPath(path);
  const installed = yield* realPath(versions);

  if (launcher !== undefined && installed !== undefined && dirname(launcher) === installed) return path;

  return yield* new OfficeError({ message: "Claude Code needs its native ~/.local/bin/claude launcher for unattended updates" });
});

const nativeCodex = Effect.gen(function* () {
  const launcher = join(yield* home, ".local/bin/codex");
  const current = join(yield* folderFrom("CODEX_HOME", join(yield* home, ".codex")), "packages/standalone/current");
  const target = yield* realPath(launcher);

  // Standalone releases use one of these two layouts.
  for (const entry of ["bin/codex", "codex"]) {
    if (target !== undefined && target === (yield* realPath(join(current, entry)))) return launcher;
  }

  return yield* new OfficeError({ message: "Codex needs its standalone ~/.local/bin/codex launcher for unattended updates" });
});

const inherited = ["HOME", "PATH", "LANG", "LC_ALL", "USER", "LOGNAME", "TMPDIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR",
  "MISE_CONFIG_DIR", "MISE_DATA_DIR", "MISE_STATE_DIR", "MISE_CACHE_DIR", "CODEX_HOME"];

/** The variables an updater runs with: these alone, none of the caller's others. */
const updateEnvironment = Effect.gen(function* () {
  // Updaters don't need provider secrets or caller proxy settings (notably NO_PROXY).
  const set = yield* Effect.forEach(inherited, (key) => Effect.map(Config.option(Config.String(key)), (value) => Option.map(value, (text) => [key, text] as const)));

  return { ...managedAgentEnvironment, CI: "1", ...Object.fromEntries(set.flatMap((entry) => (Option.isSome(entry) ? [entry.value] : []))) };
});

const executeUpdate = Effect.fnUntraced(function* (envFile: string, programDir: string, command: readonly string[], screened = false) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const environment = yield* updateEnvironment;
  const env = screened ? { ...environment, [behindSfwVariable]: "1" } : environment;

  const script = '. "$1"; unset HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY http_proxy https_proxy all_proxy no_proxy; PATH=$2:$PATH; export PATH; shift 2; exec "$@"';
  // Not detached: an updater run from a terminal stops with it.
  const child = ChildProcess.make("/bin/sh", ["-ec", script, "sh", envFile, programDir, ...command], { cwd: "/", env, detached: false, stdin: "ignore", stdout: "inherit", stderr: "inherit" });
  const code = yield* Effect.scoped(Effect.flatMap(spawner.spawn(child), (handle) => handle.exitCode)).pipe(officeFailure);

  if (code !== 0) return yield* new OfficeError({ message: `native updater exited ${code}` });
});

const openCodeVersion = Effect.fnUntraced(function* (program: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const command = ChildProcess.make(program, ["--version"], { cwd: "/", env: yield* updateEnvironment, detached: false, stdin: "ignore", stdout: "pipe", stderr: "ignore" });

  const [out, code] = yield* Effect.scoped(Effect.gen(function* () {
    const child = yield* spawner.spawn(command);

    return yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode], { concurrency: "unbounded" });
  })).pipe(
    officeFailure,
    Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.fail(new OfficeError({ message: `${program} --version did not answer within 10s` })) }),
  );

  if (code !== 0) return yield* new OfficeError({ message: `${program} --version exited ${code}` });

  const version = /^(?:opencode )?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)$/i.exec(out.trim())?.[1];

  if (version === undefined) return yield* new OfficeError({ message: "the installed OpenCode did not report a release version" });

  return version;
});

/** Runs one updater, reporting its failure on standard error; whether it failed. */
const reported = (what: string, update: Effect.Effect<void, { readonly message: string }, ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | HttpClient.HttpClient>) =>
  update.pipe(Effect.as(false), Effect.catch((error) => Console.error(`office: ${what} update failed: ${error.message}`).pipe(Effect.as(true))));

/** Manual and timer invocations enter the same locked narrow operation. */
export const updateAgentClis = Effect.fn("agent-cli-update.run")(function* (office: Office) {
  if (office.opencode.managed === undefined || process.platform !== "linux") return yield* new OfficeError({ message: "agent CLI updates require a managed Linux host" });

  if (yield* inManagedServer(office)) return yield* new OfficeError({ message: `run office cron run ${agentUpdateJob} from a separate terminal, not one owned by the managed server` });

  return yield* withUpdateLock(Effect.gen(function* () {
    const launch = yield* recordedAgentUpdate(office);
    const before = yield* updatePeer(office);

    if (before === undefined) {
      yield* Console.log("office: managed OpenCode is stopped; no agent CLI updates");

      return 0;
    }

    const claude = yield* reported("Claude Code", Effect.gen(function* () {
      const program = yield* nativeClaude;

      yield* Console.log("office: running claude update");
      yield* executeUpdate(launch.env, dirname(program), [program, "update"]);
    }));

    const codex = yield* reported("Codex", Effect.gen(function* () {
      const program = yield* nativeCodex;

      yield* Console.log("office: running codex update");
      yield* executeUpdate(launch.env, dirname(program), [program, "update"]);
    }));

    // A server that stopped meanwhile is left alone: nothing more to update.
    const opencode = yield* reported("OpenCode", Effect.gen(function* () {
      if (launch.sfw === undefined) return yield* new OfficeError({ message: "recorded Socket Firewall is unavailable; OpenCode is not upgraded without screening" });

      if (launch.program !== join(yield* plain(() => opencodeBin()), "opencode")) return yield* new OfficeError({ message: "OpenCode needs its native ~/.opencode/bin/opencode launcher for unattended updates" });

      if (!(yield* attempt(updatePeer(office)))) return;

      yield* Console.log("office: running sfw opencode upgrade");
      yield* executeUpdate(launch.env, dirname(launch.program), [launch.sfw, "opencode", "upgrade"], true);

      const installed = yield* openCodeVersion(launch.program);
      const peer = yield* attempt(updatePeer(office));

      if (peer === undefined) return;

      if (compareVersions(installed, peer.version) < 0) return yield* new OfficeError({ message: `installed OpenCode ${installed} is older than the running ${peer.version}; leaving the server alone` });

      if (!peer.owned || peer.version !== installed) yield* attempt(applyAgentServerVersion(office, launch.program, installed, peer));
      else yield* Console.log(`office: managed OpenCode ${installed} is already current at PID ${peer.pid}`);
    }));

    return claude || codex || opencode ? 1 : 0;
  }));
});

/** The managed server's agent CLI update job, which the job's unit runs; not for people, so not in help. */
export const agentCliUpdateCommand = Command.make("host-agent-cli-update", {}, () => inReader(Effect.gen(function* () {
  const office = yield* commandOffice;

  yield* exitStatus(yield* updateAgentClis(office).pipe(Effect.provide(httpClient)));
}))).pipe(Command.unlisted, Command.withGlobalFlags([OfficeFlag]));
