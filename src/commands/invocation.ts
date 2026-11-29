// What the built-in commands' handlers share: the global flags, the office a command acts on, the
// process it runs in (the first one or a reader), and how a command reports progress.
import { Config, Context, Effect, Option } from "effect";
import { CliError, Flag, GlobalFlag } from "effect/cli";
import { homedir } from "node:os";

import type { Reader } from "../direct-commands.ts";
import { plain, plainPromise } from "../lib/plain.ts";
import { runReader } from "../loader/installed/reader.ts";
import { currentOffice, findOffice, type Office, type OfficeError } from "../office.ts";
import { reported, type Reporter } from "../report/index.ts";

/** `--office <dir>`: every command that acts on an office takes it, anywhere on the line. */
export const OfficeFlag = GlobalFlag.Setting("office")({
  flag: Flag.String("office").pipe(
    Flag.withMetavar("dir"),
    Flag.withDescription("the office's folder, or a folder inside it; by default the office at or above the current folder"),
    Flag.optional,
  ),
});

/** `--verbose`, for the commands that report progress. */
export const VerboseFlag = GlobalFlag.Setting("verbose")({
  flag: Flag.Boolean("verbose").pipe(
    Flag.withoutNegation,
    Flag.withDescription("show all check results in a terminal; with plain progress, show every subprocess line, not only a failed command's last lines"),
    Flag.withDefault(false),
  ),
});

/** This process: a reader bound to the office's published package set, or the first process, and the words it was given. */
export class Invocation extends Context.Service<Invocation, { readonly reader: Reader | undefined; readonly args: readonly string[] }>()("office/Invocation") {}

/** The office a command acts on: the one at or above `--office`, or the current folder. */
export const commandOffice = Effect.gen(function* () {
  const office = Option.getOrUndefined(yield* OfficeFlag);

  return yield* plain(() => currentOffice({ office }));
});

/** A flag this command needs that wasn't given, refused as the parser refuses a missing one. */
export function missingFlag(commandPath: readonly string[], option: string) {
  return Effect.fail(new CliError.ShowHelp({ commandPath, errors: [new CliError.MissingOption({ option })] }));
}

/** The office at or above `start`, or undefined when there is none. */
export const foundOffice = (start: string) => plain(() => findOffice(start)).pipe(Effect.orElseSucceed(() => undefined));

export const write = (text: string) => Effect.sync(() => {
  process.stdout.write(text);
});

export const exitStatus = (status: number) => Effect.sync(() => {
  process.exitCode = status;
});

/**
 * Runs `handler` bound to the office's published package set: the first process finds the office
 * and runs the same words in a reader, taking its exit status. In a reader, outside an office, or
 * in an office with no published set, the handler runs here.
 */
export function inReader<E, R>(handler: Effect.Effect<void, E, R>) {
  return Effect.gen(function* () {
    const { reader, args } = yield* Invocation;

    if (reader === undefined) {
      const dir = yield* foundOffice(Option.getOrElse(yield* OfficeFlag, () => process.cwd()));

      if (dir !== undefined) {
        const status = yield* plainPromise(() => runReader(dir, [...args]));

        if (status !== undefined) return yield* exitStatus(status);
      }
    }

    return yield* handler;
  });
}

/** What progress commands show first: the office and its folder. */
function officeContext(office: Office, home: string): string {
  const dir = office.dir === home || office.dir.startsWith(`${home}/`) ? `~${office.dir.slice(home.length)}` : office.dir;

  return `office ${office.name} · ${dir}`;
}

/**
 * Runs `body` with a reporter (`reported`), as the Effect it is, with this program's services. The
 * reporter is still plain: it gets a body that returns a Promise and reports how that ends.
 */
export function withReporter<R>(command: Parameters<typeof reported>[0], office: Office, body: (reporter: Reporter) => Effect.Effect<void, OfficeError, R>, options: { verbose?: boolean }) {
  return Effect.gen(function* () {
    const home = yield* Config.String("HOME").pipe(Config.withDefault(homedir()));
    const run = Effect.runPromiseWith(yield* Effect.context<R>());

    yield* plainPromise(() => reported(command, officeContext(office, home), reporter => run(body(reporter)), options));
  });
}
