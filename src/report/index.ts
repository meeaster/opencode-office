// How `office setup`, `office sync` and `office up` show progress. `reported` runs one of them with
// a reporter: live rows when stdin and stdout are a terminal, plain lines otherwise. Code deeper
// down reports through `say`, `warn` and `progress`, which go to the stage running now, or
// straight to the console when no reporter runs (other commands, tests): nothing may write around
// a live spinner. `stream` runs a slow subprocess and hands its lines to the stage as they come.
import { Cause, Console, Context, Effect, Exit, Option, Result, Stream } from "effect";
import type { Scope } from "effect";
import { ChildProcess } from "effect/process";
import type { ChildProcessSpawner } from "effect/process";

import { OfficeError } from "../office.ts";
import { PlainReporter } from "./plain.ts";
import { displayLines } from "./reporter.ts";
import type { Reporter } from "./reporter.ts";
import { untilSignal } from "./signals.ts";

export { type NextStep, type Part, type Reporter, type Stage, silentStage } from "./reporter.ts";

/** The command's reporter while `reported` runs it; undefined outside a command's report. */
export const CurrentReporter = Context.Reference<Reporter | undefined>("office/report/CurrentReporter", { defaultValue: () => undefined });

const current = Effect.service(CurrentReporter);

/** The reporter running now, if any. */
export const currentReporter: Effect.Effect<Reporter | undefined> = current;

const activeStage = Effect.map(current, reporter => reporter?.active);

/**
 * Something the user should read: the running stage's note, else a line on the console, after
 * `prefix`, which names the step there as a stage does under a reporter (such as "GitHub: ").
 */
export const say = (text: string, prefix = "") => Effect.flatMap(current, reporter => {
  if (reporter === undefined) {
    return Console.log(`${prefix}${text}`);
  }

  return reporter.active === undefined ? reporter.note(text) : reporter.active.note(text);
});

/** Something the user should know that doesn't stop the command. Without a reporter, `fallback` is printed as before. */
export const warn = (text: string, fallback = `Warning: ${text}`) => Effect.flatMap(current, reporter => {
  if (reporter === undefined) {
    return Console.log(fallback);
  }

  return reporter.active === undefined ? reporter.note(`warning: ${text}`) : reporter.active.warn(text);
});

/** What the running stage is doing now; nothing without a reporter. */
export const progress = (text: string) => Effect.flatMap(activeStage, stage => stage?.detail(text) ?? Effect.void);

/** Hands the terminal to `body` (a browser login, sudo's prompt), pausing any live display. */
export const inherit = <A, E, R>(what: string, body: Effect.Effect<A, E, R>) => Effect.flatMap(activeStage, stage => stage === undefined ? body : stage.inherit(what, body));

/** The question setup's steps put; the answer as typed, or "yes" and "no" for a confirm. */
export type Ask = (text: string) => Effect.Effect<string>;

/**
 * The `ask` setup's steps take, for prompts on a terminal: a question ending in [yes/no] becomes
 * a confirm, [yes/no/other] a choice, anything else a text prompt. Undefined without a terminal,
 * where the steps take their flags or stop, naming one.
 */
export const terminalAsk: Effect.Effect<Ask | undefined> = Effect.map(current, (reporter): Ask | undefined => {
  if (reporter === undefined || !reporter.interactive) {
    return undefined;
  }

  return (text) => {
    const choice = /\s*\[([a-z/]+)\]\s*$/.exec(text);
    const message = choice === null ? text.replace(/:\s*$/, "") : text.slice(0, choice.index);

    if (choice?.[1] === "yes/no") {
      return Effect.map(reporter.ask({ kind: "confirm", message }), yes => yes ? "yes" : "no");
    }

    if (choice !== null) {
      const options = choice[1].split("/").map((value) => ({ value, label: value.charAt(0).toUpperCase() + value.slice(1) }));

      return reporter.ask({ kind: "select", message, options });
    }

    return Effect.map(reporter.ask({ kind: "text", message }), answer => answer.trim());
  };
});

/** What `stream` saw: the exit status (1 for a signal, a timeout or a spawn error) and everything printed. */
export type Streamed = { status: number; stdout: string; stderr: string };

/** A subprocess line for the running stage only; dropped without one. */
const stageOutput = (line: string) => Effect.flatMap(activeStage, stage => stage?.output(line) ?? Effect.void);

/** A started process as `stream` reads it: its output, and its exit status once it ends. */
export type Started = { stdout: Stream.Stream<Uint8Array, unknown>; stderr: Stream.Stream<Uint8Array, unknown>; exitCode: Effect.Effect<number, unknown> };

const start = (command: string, args: Array<string>, cwd: string | undefined, env: NodeJS.ProcessEnv | undefined) =>
  ChildProcess.make(command, args, { cwd, env: env === undefined ? undefined : { ...env }, detached: false, stdin: "ignore" }).pipe(Effect.map((handle): Started => ({ stdout: handle.stdout, stderr: handle.stderr, exitCode: Effect.map(handle.exitCode, Number) })));

type StreamOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeout?: number;
  line?: (text: string) => Effect.Effect<void>;
  /** Starts the process in `stream`'s scope instead of `command`, as git's runner does. */
  started?: Effect.Effect<Started, unknown, Scope.Scope | ChildProcessSpawner.ChildProcessSpawner>;
};

/**
 * Runs a command, stdin closed, giving each display line of its output to `line` as it comes (the
 * running stage's output by default, nothing without one) and returning the whole output. Not
 * detached (`started` decides for its own process), and scoped: interrupting the fiber, past
 * `timeout` milliseconds, stops it.
 */
export const stream = Effect.fn("report.stream")(function* (command: string, args: Array<string>, { cwd, env, timeout, line = stageOutput, started }: StreamOptions = {}) {
  const collected = { stdout: "", stderr: "" };
  const pending = { stdout: "", stderr: "" };
  // A progress meter rewrites its line after each carriage return, many times a second: such an
  // update is shown at most once a second, and every line that ends in a newline is shown.
  const meter = { stdout: -Infinity, stderr: -Infinity };

  const take = (which: "stdout" | "stderr") => (text: string) => Effect.suspend(() => {
    collected[which] += text;
    pending[which] += text;

    // Each piece with the separator that ended it; the last may be a line still being written.
    const pieces = pending[which].split(/(\r\n|\r|\n)/);
    const shown: Array<string> = [];

    pending[which] = pieces.pop() ?? "";

    for (let index = 0; index < pieces.length; index += 2) {
      if (pieces[index + 1] === "\r") {
        if (performance.now() - meter[which] < 1000) {
          continue;
        }

        meter[which] = performance.now();
      }

      shown.push(...displayLines(pieces[index]));
    }

    return Effect.forEach(shown, line, { discard: true });
  });

  const read = (output: Stream.Stream<Uint8Array, unknown>, which: "stdout" | "stderr") => output.pipe(Stream.decodeText(), Stream.runForEach(take(which)));

  const run = Effect.scoped(Effect.gen(function* () {
    const child = yield* (started ?? start(command, args, cwd, env));
    const [, , status] = yield* Effect.all([read(child.stdout, "stdout"), read(child.stderr, "stderr"), child.exitCode], { concurrency: "unbounded" });

    return status;
  }));

  const ended = yield* Effect.result(timeout === undefined ? Effect.map(run, Option.some) : Effect.timeoutOption(run, timeout));
  const status = Result.isFailure(ended) ? 1 : Option.getOrElse(ended.success, () => 1);

  yield* Effect.forEach([pending.stdout, pending.stderr], rest => Effect.forEach(displayLines(rest), line, { discard: true }), { discard: true });

  const error = Result.isFailure(ended) && collected.stdout === "" && collected.stderr === "" ? errorText(ended.failure) : undefined;

  return { status, stdout: collected.stdout, stderr: error ?? collected.stderr } satisfies Streamed;
});

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

/**
 * A command that exited unsuccessfully, with a message like execFileSync's: the command, then the
 * last line it printed on stderr (git's `fatal:`, BuildKit's `ERROR:`). A long command line is
 * cut; the stage already shows the rest of the output.
 */
export class CommandFailed extends OfficeError {
  // @effect-diagnostics-next-line overriddenSchemaConstructor:off -- raised in this process, never decoded
  constructor(readonly command: Array<string>, readonly result: Streamed) {
    const line = command.join(" ");
    const said = displayLines(result.stderr).at(-1) ?? "";

    super({ message: `Command failed: ${line.length > 160 ? `${line.slice(0, 159)}…` : line}${said === "" ? "" : `\n${said}`}` });
  }
}

/** `stream`, failing with CommandFailed unless the command succeeds. */
export const streamChecked = Effect.fn("report.streamChecked")(function* (command: string, args: Array<string>, options: StreamOptions = {}) {
  const result = yield* stream(command, args, options);

  if (result.status !== 0) {
    return yield* Effect.fail(new CommandFailed([command, ...args], result));
  }

  return result;
});

/** Whether progress goes to a terminal, so the live renderer is used. */
export const onTerminal = Effect.sync(() => process.stdout.isTTY === true && process.stdin.isTTY === true);

/** A blocking child killed by the same Ctrl+C: execFileSync's error names the signal. */
const killedBySigint = (defect: unknown) => defect instanceof Error && "signal" in defect && defect.signal === "SIGINT";

const exitStatus = (status: number) => Effect.sync(() => {
  process.exitCode = status;
});

/**
 * Runs an office command with a reporter, which `say`, `warn`, `progress`, `stream` and `inherit`
 * reach through `CurrentReporter`. An OfficeError stops it with the reason and exit status 1, a
 * cancelled prompt with 130; a defect is reported and passed on. SIGINT, SIGTERM or SIGHUP
 * interrupts the command, which stops every child process it started in a scope, says it was
 * interrupted and ends the process: status 130 for Ctrl+C, and SIGTERM or SIGHUP raised again,
 * so it dies of that signal.
 */
export const reported = <R>(command: "setup" | "sync" | "up" | "upgrade-tools" | "refresh" | "check" | "packages update" | "apps deploy", context: string, body: (reporter: Reporter) => Effect.Effect<void, OfficeError, R>, { verbose = false } = {}) => Effect.scoped(Effect.gen(function* () {
  const name = `office ${command}`;
  const rerun = `Run ${name} again to continue`;
  // The live renderer loads only when a terminal will show it.
  const reporter: Reporter = (yield* onTerminal) ? yield* (yield* Effect.promise(() => import("./terminal.ts"))).terminalReporter(name, rerun) : new PlainReporter(name, verbose);
  // The signal handlers are in place before the first line.
  const { exit, stop } = yield* untilSignal(Effect.andThen(reporter.begin(context), body(reporter)).pipe(Effect.provideService(CurrentReporter, reporter)), reporter.interrupted());

  if (Exit.isSuccess(exit)) {
    return;
  }

  // A cancelled prompt said so and interrupted the command.
  if (Cause.hasInterruptsOnly(exit.cause)) {
    return yield* exitStatus(130);
  }

  const defect = Cause.findDefect(exit.cause);

  if (Result.isSuccess(defect) && killedBySigint(defect.success)) {
    return yield* stop("SIGINT");
  }

  const error = Cause.findErrorOption(exit.cause);
  const reason = Option.isSome(error) ? error.value.message : Result.isSuccess(defect) ? errorText(defect.success) : Cause.pretty(exit.cause);

  yield* reporter.active?.fail() ?? Effect.void;
  yield* reporter.stopped(reason);
  yield* exitStatus(1);

  if (Option.isNone(error)) {
    return yield* Effect.die(Result.isSuccess(defect) ? defect.success : Cause.squash(exit.cause));
  }
}));
