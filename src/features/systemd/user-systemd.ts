// systemd's user manager, as office reaches it: the one place that runs systemctl and systemd-run.
// Building the command line, reading the output and wording the failure happen here and nowhere else.
import { Context, Effect, Layer } from "effect";
import { ChildProcessSpawner } from "effect/process";

import { OfficeError } from "../../office.ts";
import { runCommand } from "../tools/process.ts";

/**
 * What systemd reports of a unit, as office reads it before touching the unit; `stale` is
 * NeedDaemonReload, `sub` its SubState, and `exited` how its last main process ended (systemd's
 * ExecMainPID, ExecMainCode and ExecMainStatus, as it prints them).
 */
export type UnitState = {
  fragment: string; dropIns: string; active: string; sub: string; enabled: string; pid: number; invocation: string; stale: boolean;
  exited: { pid: number; code: string; status: string };
};

/** What systemd reports of a timer: whether it is active, and when it next and last elapsed. */
export type TimerSchedule = { active: boolean; next?: string; last?: string };

const unitProperties = ["FragmentPath", "DropInPaths", "ActiveState", "SubState", "UnitFileState", "MainPID", "InvocationID", "NeedDaemonReload", "ExecMainPID", "ExecMainCode", "ExecMainStatus"];

const timerProperties = ["ActiveState", "NextElapseUSecRealtime", "LastTriggerUSec"];

/** `key=value` lines as systemctl prints them; a key not printed reads as "". */
function reader(text: string) {
  const lines = text.split("\n");

  return (key: string) => lines.find(line => line.startsWith(`${key}=`))?.slice(key.length + 1) ?? "";
}

export function unitStateOf(text: string): UnitState {
  const read = reader(text);

  return {
    fragment: read("FragmentPath"), dropIns: read("DropInPaths"), active: read("ActiveState"), sub: read("SubState"), enabled: read("UnitFileState"),
    pid: Number(read("MainPID")) || 0, invocation: read("InvocationID"), stale: read("NeedDaemonReload") === "yes",
    exited: { pid: Number(read("ExecMainPID")) || 0, code: read("ExecMainCode"), status: read("ExecMainStatus") },
  };
}

/** The user manager's operations office performs; each fails with the manager's own words. */
export class UserSystemd extends Context.Service<UserSystemd, {
  /** Whether this machine has a user manager to talk to; macOS and some WSL setups don't. */
  readonly available: Effect.Effect<boolean>;
  /** What the manager reports of a unit, a service or a timer. */
  readonly state: (unit: string) => Effect.Effect<UnitState, OfficeError>;
  /** Whether the unit is active; false when the manager can't say. */
  readonly isActive: (unit: string) => Effect.Effect<boolean>;
  readonly timer: (unit: string) => Effect.Effect<TimerSchedule, OfficeError>;
  /** The manager's own environment, which the units it starts get. */
  readonly environment: Effect.Effect<Readonly<Record<string, string>>, OfficeError>;
  /**
   * Enables units (a name, or a unit file's path), starting them with `start`. The manager reloads
   * after it, unless `reload` is false, which leaves each unit needing a reload.
   */
  readonly enable: (units: ReadonlyArray<string>, options?: { readonly start?: boolean; readonly reload?: boolean }) => Effect.Effect<void, OfficeError>;
  /** Stops and disables units; the manager reloads after it. */
  readonly disable: (units: ReadonlyArray<string>) => Effect.Effect<void, OfficeError>;
  readonly start: (unit: string) => Effect.Effect<void, OfficeError>;
  readonly stop: (units: ReadonlyArray<string>) => Effect.Effect<void, OfficeError>;
  readonly restart: (unit: string) => Effect.Effect<void, OfficeError>;
  /** Restarts a running unit; a stopped one stays stopped. */
  readonly tryRestart: (unit: string) => Effect.Effect<void, OfficeError>;
  /** Has the manager reread every unit file. */
  readonly reload: Effect.Effect<void, OfficeError>;
  /**
   * Runs `script` with /bin/sh as the transient unit `unit`, which the manager collects when it
   * ends; returns once the manager has queued it, not when it ran.
   */
  readonly queue: (unit: string, script: string) => Effect.Effect<void, OfficeError>;
}>()("office/UserSystemd") {
  static readonly layer = Layer.effect(UserSystemd, Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const ran = (argv: ReadonlyArray<string>) => runCommand(argv).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

    const systemctl = Effect.fnUntraced(function* (args: ReadonlyArray<string>) {
      const result = yield* ran(["systemctl", "--user", ...args]);

      if (result.status !== 0) {
        return yield* new OfficeError({ message: `systemctl --user ${args.join(" ")} failed: ${result.stderr.trim() || "see systemd's user journal"}` });
      }

      return result.stdout;
    });

    return UserSystemd.of({
      available: Effect.map(ran(["systemctl", "--user", "show", "--property=Version"]), result => result.status === 0).pipe(Effect.withSpan("UserSystemd.available")),
      state: Effect.fn("UserSystemd.state")(function* (unit: string) {
        return unitStateOf(yield* systemctl(["show", `--property=${unitProperties.join(",")}`, unit]));
      }),
      isActive: Effect.fn("UserSystemd.isActive")(function* (unit: string) {
        return (yield* ran(["systemctl", "--user", "is-active", "--quiet", unit])).status === 0;
      }),
      timer: Effect.fn("UserSystemd.timer")(function* (unit: string) {
        const read = reader(yield* systemctl(["show", unit, `--property=${timerProperties.join(",")}`]));
        const schedule: TimerSchedule = { active: read("ActiveState") === "active" };
        const next = read("NextElapseUSecRealtime");
        const last = read("LastTriggerUSec");

        if (next !== "") {
          schedule.next = next;
        }

        if (last !== "") {
          schedule.last = last;
        }

        return schedule;
      }),
      environment: Effect.gen(function* () {
        const entries: Record<string, string> = {};

        for (const line of (yield* systemctl(["show-environment"])).split("\n")) {
          const at = line.indexOf("=");

          if (at > 0 && !(line.slice(0, at) in entries)) {
            entries[line.slice(0, at)] = line.slice(at + 1);
          }
        }

        return entries;
      }).pipe(Effect.withSpan("UserSystemd.environment")),
      enable: Effect.fn("UserSystemd.enable")(function* (units: ReadonlyArray<string>, { start = false, reload = true }: { readonly start?: boolean; readonly reload?: boolean } = {}) {
        yield* systemctl(["enable", ...(reload ? [] : ["--no-reload"]), ...(start ? ["--now"] : []), ...units]);
      }),
      disable: Effect.fn("UserSystemd.disable")(function* (units: ReadonlyArray<string>) {
        yield* systemctl(["disable", "--now", ...units]);
      }),
      start: Effect.fn("UserSystemd.start")(function* (unit: string) {
        yield* systemctl(["start", unit]);
      }),
      stop: Effect.fn("UserSystemd.stop")(function* (units: ReadonlyArray<string>) {
        yield* systemctl(["stop", ...units]);
      }),
      restart: Effect.fn("UserSystemd.restart")(function* (unit: string) {
        yield* systemctl(["restart", unit]);
      }),
      tryRestart: Effect.fn("UserSystemd.tryRestart")(function* (unit: string) {
        yield* systemctl(["try-restart", unit]);
      }),
      reload: Effect.asVoid(systemctl(["daemon-reload"])).pipe(Effect.withSpan("UserSystemd.reload")),
      queue: Effect.fn("UserSystemd.queue")(function* (unit: string, script: string) {
        const result = yield* ran(["systemd-run", "--user", "--collect", "--no-block", "--quiet", "--unit", unit, "/bin/sh", "-c", script]);

        if (result.status !== 0) {
          return yield* new OfficeError({ message: `systemd-run --user --unit ${unit} failed: ${result.stderr.trim() || "see systemd's user journal"}` });
        }
      }),
    });
  }));
}
