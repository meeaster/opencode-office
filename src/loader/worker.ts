import { constants } from "node:os";
import { Config, Effect, Option } from "effect";
import { ChildProcess, type ChildProcessSpawner } from "effect/process";
import { resultDescriptor } from "../command-stdout.ts";
import { OfficeError } from "../office.ts";
import { toolPath } from "../tool.ts";

function program() {
  return Bun.isStandaloneExecutable ? [process.execPath] : [process.execPath, "--no-install", toolPath("src/cli.ts")];
}

const callerOptions = "OFFICE_CALLER_BUN_OPTIONS";

/**
 * The compiled evaluator preserves symlinks, so a definition loaded through its set's link
 * resolves its imports inside that set. The checkout's pnpm-installed dependencies don't
 * resolve under the flag.
 */
const evaluatorEnv = Effect.gen(function* () {
  if (!Bun.isStandaloneExecutable) return undefined;
  const caller = Option.getOrUndefined(yield* Config.option(Config.String("BUN_OPTIONS")).pipe(Effect.orDie));

  return { BUN_OPTIONS: [caller, "--preserve-symlinks"].filter(Boolean).join(" "), [callerOptions]: caller ?? "" };
});

/** Gives processes the evaluator starts the caller's BUN_OPTIONS back. Runs before anything reads `Config`, which copies the environment once. */
export const restoreCallerEnv = Effect.sync(() => {
  const caller = process.env[callerOptions];

  if (caller === undefined) return;
  delete process.env[callerOptions];

  if (caller) process.env.BUN_OPTIONS = caller;
  else delete process.env.BUN_OPTIONS;
});

const forwarded = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/**
 * Sends Ctrl+C (SIGINT), SIGTERM and a closed terminal's SIGHUP on to the worker `pid` until the
 * scope closes, so the worker stops what it started and ends; this process then ends with its status.
 */
const forwardInterrupts = (pid: number) => Effect.acquireRelease(
  Effect.sync(() => {
    const forward = (signal: (typeof forwarded)[number]) => () => {
      try {
        process.kill(pid, signal);
      } catch {
        // The worker has exited: there is nothing to forward to.
      }
    };

    const stops = forwarded.map(signal => [signal, forward(signal)] as const);

    for (const [signal, stop] of stops) process.once(signal, stop);

    return stops;
  }),
  stops => Effect.sync(() => {
    for (const [signal, stop] of stops) process.off(signal, stop);
  }),
);

const signalled = /receipt of signal: '(\w+)'/;

/** How the worker ended, as a shell reports it: its exit code, or 128 and the signal that ended it. */
export const workerStatus = (handle: ChildProcessSpawner.ChildProcessHandle) => handle.exitCode.pipe(
  Effect.map(Number),
  Effect.catchTag("PlatformError", error => {
    // The signal is named only in the error the platform wraps.
    const signal = signalled.exec(error.cause instanceof Error ? error.cause.message : "")?.[1];
    const number = Object.entries(constants.signals).find(([name]) => name === signal)?.[1];

    return number === undefined ? Effect.fail(error) : Effect.succeed(128 + number);
  }),
);

/**
 * Starts `command` with the caller's standard input, output and error, forwarding Ctrl+C until the
 * scope closes; with `resultPipe`, also a pipe on descriptor 4 the caller reads through the
 * handle's `getOutputFd`.
 */
export const spawnWorker = Effect.fn("worker.spawn")(function* (command: readonly [string, ...string[]], env: Record<string, string> | undefined, resultPipe = false) {
  const [file, ...args] = command;

  const handle = yield* ChildProcess.make(file, args, {
    env,
    extendEnv: true,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
    detached: false,
    additionalFds: resultPipe ? { [`fd${resultDescriptor}` as const]: { type: "output" } } : undefined,
  });

  yield* forwardInterrupts(handle.pid);

  return handle;
});

/** Runs an evaluator to completion with no result pipe; its exit status. */
export const runEvaluator = Effect.fn("worker.runEvaluator")(function* (args: readonly string[]) {
  const [file, ...rest] = program();
  const handle = yield* spawnWorker([file, ...rest, ...args], yield* evaluatorEnv);

  return yield* workerStatus(handle);
}, Effect.scoped, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));

/** Starts a reader bound to the office at `dir` with a result pipe on descriptor 4, which stays open with the scope. */
export const startReader = Effect.fn("worker.startReader")(function* (dir: string, args: readonly string[]) {
  const [file, ...rest] = program();

  return yield* spawnWorker([file, ...rest, "--package-reader", dir, ...args], yield* evaluatorEnv, true);
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));
