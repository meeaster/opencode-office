// How a command ends when it is signalled: interrupted, so every child process it started in a
// scope stops with it, then the process ends as the signal would have ended it.
import { Deferred, Effect, Exit, Fiber } from "effect";

import { flushTrace } from "../lib/trace.ts";

/** The signals a command answers: Ctrl+C, a termination request, and a closed terminal. */
export type Signal = "SIGINT" | "SIGTERM" | "SIGHUP";

const answered: readonly Signal[] = ["SIGINT", "SIGTERM", "SIGHUP"];

/**
 * Answers each signal: the fired Deferred says which, and `end` ends the process as each did
 * before, Ctrl+C with status 130 and the others by the signal itself. The handlers stay until
 * then, so a second signal (a reader gets Ctrl+C from the terminal and again from the first
 * process) doesn't kill the process during its cleanup.
 */
const signals = Effect.gen(function* () {
  const fired = yield* Deferred.make<Signal>();

  return yield* Effect.acquireRelease(
    Effect.sync(() => {
      const handlers = new Map(answered.map(signal => [signal, () => Deferred.doneUnsafe(fired, Exit.succeed(signal))]));

      for (const [signal, handler] of handlers) process.on(signal, handler);

      return handlers;
    }),
    handlers => Effect.sync(() => {
      for (const [signal, handler] of handlers) process.off(signal, handler);
    }),
  ).pipe(Effect.map(handlers => {
    const end = (signal: Signal) => Effect.gen(function* () {
      yield* flushTrace;

      if (signal === "SIGINT") return yield* Effect.sync(() => process.exit(130));

      yield* Effect.sync(() => {
        const handler = handlers.get(signal);

        if (handler) process.off(signal, handler);
        process.kill(process.pid, signal);
      });
      // Only if something else still answers the signal.
      yield* Effect.sleep("1 second");

      return yield* Effect.sync(() => process.exit(signal === "SIGHUP" ? 129 : 143));
    });

    return { fired, end };
  }));
});

/**
 * Runs `body` until it ends or the process is signalled. A signal interrupts it, then
 * `interrupted` runs and the process ends as `end` says. Otherwise succeeds with how `body`
 * ended and `stop`, which interrupts and ends the same way for a signal `body` ended in.
 */
export const untilSignal = <A, E, R>(body: Effect.Effect<A, E, R>, interrupted: Effect.Effect<void> = Effect.void) => Effect.gen(function* () {
  const { fired, end } = yield* signals;
  const fiber = yield* body.pipe(Effect.forkChild({ startImmediately: true }));
  const raced = yield* Effect.raceFirst(Effect.map(Fiber.await(fiber), exit => ({ exit })), Effect.map(Deferred.await(fired), signal => ({ signal })));

  const stop = Effect.fnUntraced(function* (signal: Signal) {
    yield* Fiber.interrupt(fiber);
    // A closed terminal can refuse the last line; the process still ends.
    yield* Effect.exit(interrupted);

    return yield* end(signal);
  });

  if ("signal" in raced) return yield* stop(raced.signal);

  return { exit: raced.exit, stop };
});
