// systemd's user manager, as this package reaches it: the one place that runs systemctl. Building
// the command line, reading the output and wording the failure happen here and nowhere else. The
// live manager is the default; a test provides its in-memory one with `Effect.provideService`.
import { Context, Effect, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { PackageError } from "@office/core/sdk";

/**
 * What systemd reports of a unit, as this package reads it before touching the unit; `stale` is
 * NeedDaemonReload, `sub` its SubState, and `exited` how its last main process ended (systemd's
 * ExecMainPID, ExecMainCode and ExecMainStatus, as it prints them).
 */
export type UnitState = {
  fragment: string; dropIns: string; active: string; sub: string; enabled: string; pid: number; invocation: string; stale: boolean;
  exited: { pid: number; code: string; status: string };
};

/** What systemd reports of a timer: whether it is active, and when it next and last elapsed. */
export type TimerSchedule = { active: boolean; next?: string; last?: string };

type Ask<A> = Effect.Effect<A, PackageError, ChildProcessSpawner.ChildProcessSpawner>;

/** The user manager's operations this package performs; each fails with the manager's own words. */
export type Manager = {
  /** What the manager reports of a unit, a service or a timer. */
  readonly state: (unit: string) => Ask<UnitState>;
  readonly timer: (unit: string) => Ask<TimerSchedule>;
  /**
   * Enables units, starting them with `start`. The manager reloads after it, unless `reload` is
   * false, which leaves each unit needing a reload.
   */
  readonly enable: (units: ReadonlyArray<string>, options?: { readonly start?: boolean; readonly reload?: boolean }) => Ask<void>;
  /** Stops and disables units; the manager reloads after it. */
  readonly disable: (units: ReadonlyArray<string>) => Ask<void>;
  readonly start: (unit: string) => Ask<void>;
  readonly stop: (units: ReadonlyArray<string>) => Ask<void>;
  readonly restart: (unit: string) => Ask<void>;
  /** Restarts a running unit; a stopped one stays stopped. */
  readonly tryRestart: (unit: string) => Ask<void>;
  /** Has the manager reread every unit file. */
  readonly reload: Ask<void>;
};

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

/** `systemctl --user args`: its standard output, or the failure in systemctl's words. */
const systemctl = Effect.fnUntraced(function* (args: ReadonlyArray<string>) {
  const ran = yield* Effect.scoped(Effect.gen(function* () {
    const child = yield* ChildProcess.make("systemctl", ["--user", ...args], { detached: false, stdin: "ignore" });
    const [stdout, stderr, status] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode], { concurrency: "unbounded" });

    return { status: Number(status), stdout, stderr };
  })).pipe(Effect.catchTag("PlatformError", error => Effect.succeed({ status: 1, stdout: "", stderr: error.message })));

  if (ran.status !== 0) {
    return yield* new PackageError({ message: `systemctl --user ${args.join(" ")} failed: ${ran.stderr.trim() || "see systemd's user journal"}` });
  }

  return ran.stdout;
});

const live: Manager = {
  state: Effect.fn("UserSystemd.state")(function* (unit: string) {
    return unitStateOf(yield* systemctl(["show", `--property=${unitProperties.join(",")}`, unit]));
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
};

/** The user manager this package's functions talk to: the live one unless a test provides another. */
export const UserSystemd = Context.Reference<Manager>("office/systemd/UserSystemd", { defaultValue: () => live });
