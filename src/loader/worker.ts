import { constants } from "node:os";
import { Effect, FileSystem } from "effect";
import { ChildProcess } from "effect/process";
import type { ChildProcessSpawner } from "effect/process";
import { resultDescriptor } from "../command-stdout.ts";
import { bunOptions, evaluatorExecutable, evaluatorVariable } from "../lib/env.ts";
import { OfficeError } from "../office.ts";
import { toolPath } from "../tool.ts";

type Evaluator = { readonly command: readonly [string, ...Array<string>]; readonly compiled: boolean };

/**
 * The program a worker runs: the executable itself, or from source the checkout's CLI, or the
 * compiled `evaluatorVariable` executable when it is set. Whoever prepares a worker's input asks this too.
 */
export const evaluator: Effect.Effect<Evaluator, OfficeError, FileSystem.FileSystem> = Effect.gen(function* () {
  if (Bun.isStandaloneExecutable) {
    return { command: [process.execPath] as const, compiled: true };
  }
  const executable = yield* evaluatorExecutable;

  if (executable === undefined) {
    return { command: [process.execPath, "--no-install", toolPath("src/cli.ts")] as const, compiled: false };
  }

  if (!(yield* (yield* FileSystem.FileSystem).exists(executable))) {
    return yield* new OfficeError({ message: `${evaluatorVariable} is ${executable}, which doesn't exist` });
  }

  return { command: [executable] as const, compiled: true };
}).pipe(Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));

const callerOptions = "OFFICE_CALLER_BUN_OPTIONS";

/**
 * The compiled evaluator preserves symlinks, so a definition loaded through its set's link
 * resolves its imports inside that set. The checkout's pnpm-installed dependencies don't
 * resolve under the flag.
 */
const evaluatorEnv = Effect.fnUntraced(function* ({ compiled }: Evaluator) {
  if (!compiled) {
    return undefined;
  }
  const caller = yield* bunOptions;

  return { BUN_OPTIONS: [caller, "--preserve-symlinks"].filter(Boolean).join(" "), [callerOptions]: caller ?? "" };
});

/** Gives processes the evaluator starts the caller's BUN_OPTIONS back. Runs before anything reads `Config`, which copies the environment once. */
export const restoreCallerEnv = Effect.sync(() => {
  const caller = process.env[callerOptions];

  if (caller === undefined) {
    return;
  }
  delete process.env[callerOptions];

  if (caller) {
    process.env.BUN_OPTIONS = caller;
  } else {
    delete process.env.BUN_OPTIONS;
  }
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

    for (const [signal, stop] of stops) {
      process.once(signal, stop);
    }

    return stops;
  }),
  stops => Effect.sync(() => {
    for (const [signal, stop] of stops) {
      process.off(signal, stop);
    }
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
export const spawnWorker = Effect.fn("worker.spawn")(function* (command: readonly [string, ...Array<string>], env: Record<string, string> | undefined, resultPipe = false) {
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
export const runEvaluator = Effect.fn("worker.runEvaluator")(function* (args: ReadonlyArray<string>) {
  const program = yield* evaluator;
  const handle = yield* spawnWorker([...program.command, ...args], yield* evaluatorEnv(program));

  return yield* workerStatus(handle);
}, Effect.scoped, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));

/** Starts a reader bound to the office at `dir` with a result pipe on descriptor 4, which stays open with the scope. */
export const startReader = Effect.fn("worker.startReader")(function* (dir: string, args: ReadonlyArray<string>) {
  const program = yield* evaluator;

  return yield* spawnWorker([...program.command, "--package-reader", dir, ...args], yield* evaluatorEnv(program), true);
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));
