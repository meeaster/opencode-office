import { Effect, Stream } from "effect";
import { ChildProcess } from "effect/process";

/** How a command run to its end went: the exit status (1 when it didn't start or ran past its time) and what it printed. */
export type Ran = { status: number; stdout: string; stderr: string };

/**
 * Runs `argv` to its end, stdin closed and its output kept: in `cwd`, with exactly `env`, or this
 * process's environment and `env` over it with `extendEnv`. Not detached, so a Ctrl+C in the
 * terminal reaches it too; past `timeout` milliseconds it is stopped. A command that doesn't start
 * reads as status 1 with the reason as its standard error.
 */
export const runCommand = Effect.fnUntraced(function* (argv: ReadonlyArray<string>, { cwd, env, extendEnv = false, timeout }: { cwd?: string; env?: Readonly<Record<string, string | undefined>>; extendEnv?: boolean; timeout?: number } = {}) {
  const [command = "", ...args] = argv;

  const ran = Effect.scoped(Effect.gen(function* () {
    const child = yield* ChildProcess.make(command, args, { cwd, env: env === undefined ? undefined : { ...env }, extendEnv, detached: false, stdin: "ignore" });
    const [stdout, stderr, status] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode], { concurrency: "unbounded" });

    return { status: Number(status), stdout, stderr } satisfies Ran;
  }));

  return yield* (timeout === undefined ? ran : ran.pipe(Effect.timeout(timeout))).pipe(
    Effect.catchTag("TimeoutError", () => Effect.succeed({ status: 1, stdout: "", stderr: `no answer within ${timeout} ms` } satisfies Ran)),
    Effect.catchTag("PlatformError", (error) => Effect.succeed({ status: 1, stdout: "", stderr: error.message } satisfies Ran)),
  );
});
