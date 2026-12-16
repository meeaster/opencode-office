import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { Config, Console, Deferred, Effect, FileSystem, Option, Schema, SemVer, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { CommandInputs } from "@office/core/sdk";
import { PackageError } from "@office/core/sdk";
import { runningUnit } from "@office/core/systemd/handles";
import { serverUnitName } from "./unit-state.ts";
import { verifiedInfo } from "./request.ts";
import type { Settings } from "./settings.ts";

type Policy = NonNullable<typeof Settings.Type.server>["after_upgrade"];

export function activation(runningVersion: SemVer.SemVer, installedVersion: SemVer.SemVer, policy: Policy) {
  const order = SemVer.Order(installedVersion, runningVersion);
  return order < 0 ? "downgrade" : order === 0 ? "current" : policy;
}

const error = (message: string) => new PackageError({ message });

export const release = (value: string | undefined) => Schema.decodeUnknownEffect(Schema.SemVerFromString)(value?.trim().replace(/^(?:opencode )?v?/i, "")).pipe(
  Effect.mapError(() => error("OpenCode did not report a release version")),
);

// The lease survives a binary swap. Closing the worker's stdin (also on interruption) releases it.
const withLock = Effect.fnUntraced(function* <E, R>(path: string, run: Effect.Effect<void, E, R>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const release = yield* Deferred.make<void>();
  const lease = yield* spawner.spawn(ChildProcess.make("/usr/bin/flock", [
    "--nonblock", "--conflict-exit-code", "75", path, "/bin/sh", "-c", "printf .; exec /usr/bin/cat >/dev/null",
  ], { detached: false, stdin: Stream.fromEffectDrain(Deferred.await(release)), stdout: "pipe", stderr: "inherit" }));
  if (Option.isNone(yield* Stream.runHead(lease.stdout))) {
    if ((yield* lease.exitCode) === 75) {
      return yield* Console.log("office: the OpenCode upgrade is already running");
    }
    return yield* error("could not acquire the OpenCode upgrade lock");
  }
  return yield* run.pipe(Effect.ensuring(Deferred.succeed(release, undefined).pipe(Effect.andThen(lease.exitCode), Effect.ignore)));
}, Effect.scoped);

const exitCode = Effect.fnUntraced(function* (command: ChildProcess.Command) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* (yield* spawner.spawn(command)).exitCode;
}, Effect.scoped);

export const upgrade = Effect.fn("opencode.upgrade")(function* ({ office, settings: { server }, applied, args }: CommandInputs<typeof Settings.Type>) {
  if (args.length) {
    return yield* error("usage: office opencode upgrade");
  }
  if (!applied) {
    process.exitCode = yield* exitCode(ChildProcess.make(office.launcher, ["--office", office.dir, "applied", "command", "opencode", "upgrade"], {
      detached: false, stdout: "inherit", stderr: "inherit",
    }));
    return;
  }
  if (!server) {
    return yield* Console.log("office: this office has no OpenCode server; nothing to upgrade here. Run opencode upgrade by hand");
  }
  if (process.platform !== "linux") {
    return yield* error("OpenCode upgrades require a managed Linux host");
  }
  const home = yield* Config.String("HOME").pipe(Config.withDefault(homedir()));
  const binary = join(home, ".opencode/bin/opencode");
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(dirname(binary)))) {
    if (yield* applied.use(runningUnit, "server")) {
      return yield* error("managed OpenCode binary directory is missing: " + dirname(binary));
    }
    return yield* Console.log("office: managed OpenCode is stopped; nothing to upgrade");
  }
  yield* withLock(binary + ".upgrade.lock", Effect.gen(function* () {
    const unit = yield* applied.use(runningUnit, "server");
    if (!unit) {
      return yield* Console.log("office: managed OpenCode is stopped; nothing to upgrade");
    }
    if (server.after_upgrade === "restart") {
      const groups = yield* fs.readFileString("/proc/self/cgroup");
      if (groups.split(/[/\n]/).includes(serverUnitName(office.name))) {
        return yield* error("refusing to restart the caller's unit; run from an outside terminal");
      }
    }
    const running = yield* release((yield* verifiedInfo(server, unit.pid)).version);
    const sfw = yield* applied.installedSfw();
    // The updater needs neither the caller's secrets nor proxy exclusions.
    const inherited: Array<[string, string]> = [];
    for (const key of ["LANG", "LC_ALL", "USER", "LOGNAME", "MISE_CONFIG_DIR", "MISE_DATA_DIR", "MISE_STATE_DIR", "MISE_CACHE_DIR", "TMPDIR", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_RUNTIME_DIR", "XDG_STATE_HOME", "OPENCODE_CHANNEL"]) {
      const value = yield* Config.String(key).pipe(Config.withDefault(""));
      if (value) {
        inherited.push([key, value]);
      }
    }
    const path = yield* Config.String("PATH").pipe(Config.withDefault("/usr/bin:/bin"));
    const env = { ...Object.fromEntries(inherited), HOME: home, PATH: dirname(binary) + ":" + path, CI: "1", OPENCODE_DISABLE_AUTOUPDATE: "1", OFFICE_BEHIND_SFW: "1" };
    const options = { cwd: "/", env, detached: false, stdin: "ignore", stderr: "inherit" } as const;
    yield* Console.log("office: running sfw opencode upgrade");
    const code = yield* exitCode(ChildProcess.make(sfw, ["opencode", "upgrade"], { ...options, stdout: "inherit" }));
    if (code !== 0) {
      return yield* error(`screened OpenCode upgrade exited ${code}; the binary may have been replaced but was not activated`);
    }
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const installed = yield* Effect.scoped(Effect.gen(function* () {
      const child = yield* spawner.spawn(ChildProcess.make(binary, ["--version"], { ...options, stdout: "pipe" }));
      const text = yield* Stream.mkString(Stream.decodeText(child.stdout));
      if ((yield* child.exitCode) !== 0) {
        return yield* error("installed OpenCode --version failed");
      }
      return yield* release(text);
    })).pipe(
      Effect.mapError(e => error(`${e.message}; the binary may have been replaced but was not activated`)),
      Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.fail(error("installed OpenCode --version did not answer within 10s; the new release is installed but not activated")) }),
    );
    switch (activation(running, installed, server.after_upgrade)) {
      case "current": return yield* Console.log(`office: managed OpenCode ${SemVer.format(installed)} is already current at PID ${unit.pid}`);
      case "downgrade": return yield* error(`installed OpenCode ${SemVer.format(installed)} is older than the running ${SemVer.format(running)}; the older binary stays installed; reinstall the newer release before office up --upgrade`);
      case "hold": return yield* Console.log(`office: installed OpenCode ${SemVer.format(installed)}; holding ${SemVer.format(running)} at PID ${unit.pid}. Run office up --upgrade from an outside terminal to activate it.`);
      case "restart": {
        const { pid } = yield* unit.applyUpgrade().pipe(
          Effect.mapError(e => error(`installed OpenCode ${SemVer.format(installed)}; could not confirm activation (previously ${SemVer.format(running)} at PID ${unit.pid}): ${e.message}. Run office up --upgrade from an outside terminal.`)),
        );
        const info = yield* verifiedInfo(server, pid);
        if (!SemVer.Equivalence(yield* release(info.version), installed)) {
          return yield* error(`OpenCode at PID ${pid} did not report installed version ${SemVer.format(installed)}`);
        }
        yield* Console.log(`office: OpenCode ${SemVer.format(installed)} verified at systemd PID ${pid}`);
      }
    }
  }));
});
