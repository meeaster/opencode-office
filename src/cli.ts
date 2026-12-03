// The `office` command: initialize, sync, check and run an office. See README.md.
import { Console, Effect, Result, Runtime } from "effect";

import { commandHelp, dispatchCommand } from "./direct-commands.ts";
import type { Reader } from "./direct-commands.ts";
import { commandWords, packageRoute, reservedWord } from "./command-table.ts";
import { currentOffice, findOffice, OfficeError } from "./office.ts";
import { hasPublishedSet } from "./loader/installed/paths.ts";
import { bindReader, runReader } from "./loader/installed/reader.ts";
import { evaluateAdmission } from "./loader/publication/admission.ts";
import { restoreCallerEnv } from "./loader/worker.ts";
import { shutdownPackages } from "./loader/lifecycle/shutdown.ts";
import { emitEvent, runFullSync } from "./loader/lifecycle/full-sync.ts";
import { evaluateAccess } from "./loader/access.ts";
import { untilSignal } from "./report/signals.ts";
import { version } from "./tool.ts";
import { bundleChild } from "./lib/plugin-bundle.ts";
import { cliLayer } from "./lib/services.ts";
import { traced } from "./lib/traced.ts";

// The CLI's own commands, with the parser they are declared with, load only when one runs.
const commands = Effect.promise(() => import("./commands/office.ts"));

const exitStatus = (status: number) => Effect.sync(() => {
  process.exitCode = status;
});

const officeAt = (dir: string) => currentOffice({ office: dir });

/** The office at or above `start`, or undefined when there is none. */
const foundOffice = (start: string) => findOffice(start).pipe(Effect.orElseSucceed(() => undefined));

/**
 * Says no command matched `words`, as the parser says it, and when the office has no published
 * package set, that sync publishes one; status 2.
 */
const unknownCommand = Effect.fnUntraced(function* (dir: string | undefined, words: ReadonlyArray<string>, failures: ReadonlyArray<string>) {
  const unpublished = dir !== undefined && words[0] !== undefined && !reservedWord(words[0]) && !(yield* hasPublishedSet(dir));
  const failed = failures.length ? `; packages that failed to load, one of which may provide it: ${failures.join("; ")}` : "";
  const { unknownCommandText } = yield* commands;

  yield* Console.error(unknownCommandText(words, `${unpublished ? ". Package commands load once office sync publishes a package set: run office sync" : ""}${failed}`));
  yield* exitStatus(2);
});

/** A package command: its words as typed, which never reach the CLI's own parser. */
const packageCommand = Effect.fnUntraced(function* (args: Array<string>, words: Array<string>, office: string | undefined, bound: Reader | undefined) {
  if (bound) {
    const dispatched = yield* dispatchCommand(bound, words);

    if (!dispatched.found) {
      yield* unknownCommand(bound.dir, words, dispatched.failures);
    }

    return;
  }

  const found = yield* foundOffice(office ?? process.cwd());

  if (found) {
    const status = yield* runReader(found, args);

    if (status !== undefined) {
      return yield* exitStatus(status);
    }
  }

  yield* unknownCommand(found, words, []);
});

/**
 * The root's help, which in an office lists its package commands too: the first process asks a
 * reader bound to the office's published set for it.
 */
const rootHelp = Effect.fnUntraced(function* (args: Array<string>, office: string | undefined, bound: Reader | undefined) {
  if (!bound) {
    const found = yield* foundOffice(office ?? process.cwd());

    if (found) {
      const status = yield* runReader(found, args);

      if (status !== undefined) {
        return yield* exitStatus(status);
      }
    }
  }

  yield* (yield* commands).runCommand(["--help"], bound);
  const lines = bound ? yield* commandHelp(bound) : [];

  if (lines.length) {
    yield* Console.log(["", "Package commands:", ...lines].join("\n"));
  }
});

/** The command `args` name, in the first process or in a reader `bound` to a published package set. */
const officeCommand = Effect.fnUntraced(function* (args: Array<string>, bound: Reader | undefined) {
  const line = commandWords(args);

  if (Result.isFailure(line)) {
    return yield* new OfficeError({ message: line.failure });
  }
  const route = packageRoute(line.success);

  if (route) {
    return yield* packageCommand(args, route.words, route.office, bound);
  }
  const { office, words } = line.success;

  if (words.every(word => word === "--help" || word === "-h")) {
    return yield* rootHelp(args, office, bound);
  }

  // What the parser's --version prints, without loading it.
  if (words.length === 1 && words[0] === "--version") {
    return yield* Console.log(yield* version());
  }

  yield* (yield* commands).runCommand(args, bound);
});

/**
 * A reader's or an evaluator's work, from the worker flags the first process started it with: a
 * reader bound to a published package set finishes setup or refresh, shuts packages down, runs
 * their full-sync work, or else runs a package command or help.
 */
const workerCommand = Effect.fnUntraced(function* (args: Array<string>) {
  // An evaluator gives the processes it starts the caller's BUN_OPTIONS, not its own.
  yield* restoreCallerEnv;

  if (args[0] === "--package-admission") {
    return yield* evaluateAdmission(args[1]);
  }

  if (args[0] === "--package-access") {
    return yield* evaluateAccess(args[1]);
  }

  if (args[0] === "--bundle-plugin") {
    return yield* bundleChild(args.slice(1));
  }

  const [, dir, ...rest] = args;
  yield* bindReader(dir);
  const flag = rest[1] === dir ? rest[0] : undefined;

  if (flag === "--finish-setup") {
    const { finishSetupReader } = yield* Effect.promise(() => import("./commands/setup.ts"));

    return yield* finishSetupReader(yield* officeAt(dir), rest[2] === "shell", rest[3] || undefined, rest[4] === "verbose");
  }

  if (flag === "--shutdown") {
    if (!(yield* shutdownPackages(yield* officeAt(dir)))) {
      yield* exitStatus(1);
    }

    return;
  }

  if (flag === "--full-sync") {
    return yield* runFullSync(yield* officeAt(dir), rest[2] === "verbose", emitEvent);
  }

  if (flag === "--finish-refresh") {
    const { finishRefresh } = yield* Effect.promise(() => import("./commands/refresh.ts"));

    return yield* finishRefresh(yield* officeAt(dir), rest[2] === "verbose");
  }

  yield* officeCommand(rest, { dir });
});

const workerFlags: ReadonlySet<string | undefined> = new Set(["--package-reader", "--package-admission", "--package-access", "--bundle-plugin"]);

/**
 * Runs a worker's work until the first process forwards a signal, which interrupts it so what
 * package code started there stops before the worker ends by it.
 */
const worker = (args: Array<string>) => Effect.scoped(Effect.gen(function* () {
  const { exit } = yield* untilSignal(workerCommand(args));

  return yield* exit;
}));

const main = traced(Effect.suspend(() => {
  const args = process.argv.slice(2);

  return workerFlags.has(args[0]) ? worker(args) : officeCommand(args, undefined);
}));

/**
 * A failure's message is the one line the user sees, on standard error, with exit status 1. A
 * defect is rethrown outside the runtime, so Bun reports it as it does any uncaught error.
 */
function rendered<R>(program: Effect.Effect<void, { readonly message: string }, R>): Effect.Effect<void, never, R> {
  return program.pipe(
    Effect.catch(error => Console.error(`office: ${error.message}`).pipe(Effect.andThen(exitStatus(1)))),
    Effect.catchDefect(defect => Effect.sync(() => {
      void Promise.reject(defect);
    })),
  );
}

// BunRuntime.runMain's handler would answer Ctrl+C by interrupting the program and exiting 130,
// before a reader the CLI forwards the signal to, or the reporter, has finished; so the CLI runs
// with no handler of the runtime's, and Ctrl+C keeps working as each part of it sets up.
const runMain = Runtime.makeRunMain(({ fiber, teardown }) => {
  fiber.addObserver(exit => teardown(exit, code => {
    if (code !== 0) {
      process.exit(code);
    }
  }));
});

runMain(rendered(main).pipe(Effect.provide(cliLayer)), { disableErrorReporting: true });
