// systemd's user manager in memory, for tests of what this package asks of it (user-systemd.ts).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { Effect } from "effect";
import { PackageError } from "@office/core/sdk";

import { unitDir } from "../../../test/support/machine-folders.ts";
import { UserSystemd } from "../user-systemd.ts";
import type { Manager, TimerSchedule, UnitState } from "../user-systemd.ts";

/** A unit as the fake manager holds it; `ran` is the text its running process was started from. */
export type FakeUnit = { active: string; enabled: string; pid: number; invocation: string; ran?: string };

type Options = {
  /** The main process a start or restart of `unit` runs: its PID, by default the next of a counter from 101. */
  launch?: (unit: string) => number;
};

/**
 * A user manager in memory: what each unit's file in the unit folder held at the last reload is
 * what a start runs, so a test sees whether a reload preceded activation. As the real manager does
 * (seen on Office-Test, systemd 259), a unit needs a reload (`stale`) after its file changed on disk
 * or after an enable without one; enable and disable otherwise reload.
 *
 * `calls` records each change asked of it, in the service's terms, and `reads` each question.
 * `overrides` is laid over what a unit's state reads (a shadowing fragment, a drop-in, a stale view);
 * `refuse` makes a call fail with the manager's words and `breaks` makes a unit fail as it starts;
 * each of `reloaded` runs after a reload. `provide` runs an effect against it.
 */
export function fakeUserSystemd({ launch }: Options = {}) {
  const units = new Map<string, FakeUnit>();
  const loaded = new Map<string, string>();
  const calls: Array<string> = [];
  const reads: Array<string> = [];
  const overrides = new Map<string, Partial<UnitState>>();
  const refuse = new Map<string, string>();
  const breaks = new Set<string>();
  const marked = new Set<string>();
  let next = 100;

  const unit = (name: string): FakeUnit => {
    const found = units.get(name) ?? { active: "inactive", enabled: "disabled", pid: 0, invocation: "" };

    units.set(name, found);

    return found;
  };

  const reloaded: Array<() => void> = [];

  const reload = () => {
    loaded.clear();
    marked.clear();

    for (const file of [...units.keys(), ...overrides.keys()]) {
      const path = join(unitDir(), file);

      if (existsSync(path)) {
        loaded.set(file, readFileSync(path, "utf8"));
      }
    }

    for (const then of reloaded) {
      then();
    }
  };

  const start = (name: string) => {
    const text = loaded.get(name);
    const found = unit(name);

    if (breaks.has(name)) {
      return Object.assign(found, { active: "failed", pid: 0, invocation: "", ran: undefined });
    }

    if (text === undefined && !overrides.has(name)) {
      throw new PackageError({ message: `Unit ${name} not found.` });
    }
    const pid = launch?.(name) ?? (next += 1);

    Object.assign(found, { active: "active", pid, invocation: `run-${pid}`, ran: text });
  };

  const state = (name: string): UnitState => {
    const found = unit(name);
    const path = join(unitDir(), name);

    if (!loaded.has(name) && existsSync(path)) {
      loaded.set(name, readFileSync(path, "utf8"));
    }

    const changed = loaded.has(name) && existsSync(path) && readFileSync(path, "utf8") !== loaded.get(name);

    return {
      fragment: loaded.has(name) ? path : "", dropIns: "", active: found.active, sub: "", enabled: found.enabled, pid: found.pid, invocation: found.invocation,
      stale: marked.has(name) || changed, exited: { pid: 0, code: "", status: "" }, ...overrides.get(name),
    };
  };

  /** Records `call`, then does `change` unless the test refused it. */
  const change = (call: string, act: () => void) => Effect.suspend(() => {
    const refused = refuse.get(call);

    calls.push(refused === undefined ? call : `failed ${call}`);

    if (refused !== undefined) {
      return Effect.fail(new PackageError({ message: refused }));
    }

    return Effect.try({ try: act, catch: error => error instanceof PackageError ? error : new PackageError({ message: String(error) }) });
  });

  const read = <A>(question: string, answer: () => A) => Effect.sync(() => {
    reads.push(question);

    return answer();
  });

  const service: Manager = {
    state: name => read(`state ${name}`, () => state(name)),
    timer: name => read(`timer ${name}`, (): TimerSchedule => ({ active: state(name).active === "active" })),
    enable: (names, { start: now = false, reload: reloading = true } = {}) => change(`enable ${names.join(" ")}${now ? ", started" : ""}${reloading ? "" : ", without reload"}`, () => {
      for (const name of names) {
        unit(name).enabled = "enabled";

        if (!reloading) {
          marked.add(name);
        }
      }

      if (reloading) {
        reload();
      }

      if (now) {
        for (const name of names) {
          start(name);
        }
      }
    }),
    disable: names => change(`disable ${names.join(" ")}`, () => {
      for (const name of names) {
        Object.assign(unit(name), { enabled: "disabled", active: "inactive", pid: 0 });
      }
      reload();
    }),
    start: name => change(`start ${name}`, () => start(name)),
    stop: names => change(`stop ${names.join(" ")}`, () => {
      for (const name of names) {
        Object.assign(unit(name), { active: "inactive", pid: 0 });
      }
    }),
    restart: name => change(`restart ${name}`, () => start(name)),
    tryRestart: name => change(`try-restart ${name}`, () => {
      if (state(name).active === "active") {
        start(name);
      }
    }),
    reload: change("reload", reload),
  };

  return {
    service,
    provide: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.provideService(effect, UserSystemd, service),
    /** What the manager reports of `name` now, for assertions. */
    state,
    units,
    calls,
    reads,
    overrides,
    refuse,
    breaks,
    reloaded,
    /** Forgets the calls and questions so far. */
    reset: () => {
      calls.splice(0);
      reads.splice(0);
    },
  };
}
