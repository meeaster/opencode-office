import { Effect, Stream } from "effect";
import type { Duration } from "effect";
import { isPlatformError } from "effect/PlatformError";
import { ChildProcess } from "effect/process";

import { signalDeath } from "./lib/trace.ts";
import { OfficeError } from "./office.ts";

const failed = (args: ReadonlyArray<string>, stderr: string) => new OfficeError({ message: `Command failed: git ${args.join(" ")}\n${stderr}` });

// Every git office runs leads a process group of its own (a session, so no terminal), and
// stopping it signals the group: that reaches its transport helper (git-remote-https, ssh, a
// credential helper) and the helper's own command, which git leaves running when it is
// signalled. A process that ignores SIGTERM is killed after `forceKillAfter`. Git that can't
// reach a terminal can't prompt either, so it is told not to try.
const forceKillAfter: Duration.Input = "2 seconds";
const promptless = { GIT_TERMINAL_PROMPT: "0" };

/**
 * A signal nothing else answers ends office at once, closing no scope; git, outside the
 * terminal's process group, would miss that Ctrl+C and outlive office. So while git starts or
 * runs, such a signal stops every running git's group, once none is still starting, then ends
 * office by the signal as before. Where a command answers the signal (`reported`, the reader's
 * full sync, the worker transport), it interrupts what runs git, and closing git's scope stops it.
 */
type Fallback = { users: number; starting: number; groups: Set<number>; signal?: NodeJS.Signals };

const fallback: Fallback = { users: 0, starting: 0, groups: new Set() };

const end = (signal: NodeJS.Signals) => {
  for (const group of fallback.groups) {
    try {
      process.kill(-group, "SIGTERM");
    } catch {
      // Already gone.
    }
  }

  stopListening();
  // Death by a signal fires no exit event and leaves no time for an Effect, so only spans written synchronously can be saved.
  signalDeath.endSpans();
  process.kill(process.pid, signal);
};

const listeners = new Map((["SIGINT", "SIGTERM", "SIGHUP"] as const).map(signal => [signal, () => {
  if (process.listenerCount(signal) > 1) {
    return;
  }
  fallback.signal ??= signal;

  if (fallback.starting === 0) {
    end(fallback.signal);
  }
}]));

const stopListening = () => {
  for (const [signal, listener] of listeners) {
    process.off(signal, listener);
  }
};

/** Runs `start`, which starts git, under the fallback, and counts git's group as running until the scope closes. */
const watched = <A, E, R>(start: Effect.Effect<A, E, R>, groupOf: (started: A) => number) => Effect.acquireRelease(
  Effect.sync(() => {
    if (fallback.users++ === 0) {
      for (const [signal, listener] of listeners) {
        process.on(signal, listener);
      }
    }
    fallback.starting++;
  }),
  () => Effect.sync(() => {
    if (--fallback.users === 0) {
      stopListening();
    }
  }),
).pipe(
  Effect.andThen(start.pipe(
    Effect.tap(started => Effect.sync(() => fallback.groups.add(groupOf(started)))),
    Effect.onExit(() => Effect.sync(() => {
      fallback.starting--;

      if (fallback.signal !== undefined && fallback.starting === 0) {
        end(fallback.signal);
      }
    })),
  )),
  Effect.tap(started => Effect.addFinalizer(() => Effect.sync(() => fallback.groups.delete(groupOf(started))))),
);

/**
 * Runs git to its end in `cwd` and tells how it went, whatever its exit status; only a git that
 * doesn't start fails. `env` is set over this process's.
 */
export const runGit = Effect.fnUntraced(function* (args: ReadonlyArray<string>, cwd?: string, env?: Record<string, string>) {
  return yield* Effect.scoped(Effect.gen(function* () {
    const child = yield* watched(ChildProcess.make("git", args, { cwd, env: { ...promptless, ...env }, extendEnv: true, detached: true, forceKillAfter, stdin: "ignore" }), child => child.pid);
    const [stdout, stderr, status] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode], { concurrency: "unbounded" });

    return { status: Number(status), stdout, stderr };
  })).pipe(Effect.catchIf(isPlatformError, error => Effect.fail(new OfficeError({ message: error.message }))));
});

/** `runGit`'s trimmed standard output, or a failure quoting its standard error when git exits other than 0. */
export const git = Effect.fnUntraced(function* (args: ReadonlyArray<string>, cwd?: string, env?: Record<string, string>) {
  const ran = yield* runGit(args, cwd, env);

  if (ran.status !== 0) {
    return yield* failed(args, ran.stderr);
  }

  return ran.stdout.trim();
});
