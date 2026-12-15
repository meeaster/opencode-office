// Package help and dispatch share the same declarations and longest-match rules.
import { commandNames } from "./command-table.ts";
import { table, width, wrap } from "./help-layout.ts";
import { writeResult } from "./command-stdout.ts";
import { problemLines } from "./gather.ts";
import type { Office } from "./office.ts";
import type { DeclaredCommand, Gathered } from "./gather.ts";
import { exclusionUpdate, officeInfo } from "./lifecycle-inputs.ts";
import { machineData, OfficeError } from "./office.ts";
import { Console, Effect, Result, Schema } from "effect";
import type { AppliedCommand, CommandInputs } from "../sdk/index.ts";

/** A result written exactly as it is (`ResultText`). */
const ExactText = Schema.Struct({ exact: Schema.String });

/** A command's names, each with its usage, as help lists them. */
const namesWithUsage = (command: DeclaredCommand["command"]) => commandNames(command).map(name => command.usage === undefined ? name : `${name} ${command.usage}`).join(" | ");

/** Help's lines for package commands: one per declared command, per problem and per naming problem. */
export function packageHelp(load: Gathered) {
  return [
    ...load.commands.map(({ command }) => `  ${namesWithUsage(command)}    ${command.summary}`),
    ...problemLines(load.problems).map(problem => `  ${problem}`),
    ...[...new Set(load.names.map(problem => problem.message))].map(message => `  ${message}`),
  ];
}

export type Dispatch =
  | { found: true }
  /** No loaded package provides the command; `failures` name the packages that failed to load. */
  | { found: false; failures: Array<string> };

/**
 * The declared name or alias that starts `words` with the most words, and every command declaring
 * it; the words after it are its arguments. Undefined when no name starts them.
 */
function longestMatch(commands: ReadonlyArray<DeclaredCommand>, words: ReadonlyArray<string>) {
  let best: { name: string; length: number } | undefined;

  for (const { command } of commands) {
    for (const name of commandNames(command)) {
      const parts = name.split(" ");

      if (parts.length > words.length || parts.some((part, index) => part !== words[index])) {
        continue;
      }

      if (!best || parts.length > best.length) {
        best = { name, length: parts.length };
      }
    }
  }

  if (!best) {
    return;
  }
  const { name, length } = best;

  return { name, matches: commands.filter(({ command }) => commandNames(command).includes(name)), args: words.slice(length) };
}

/**
 * Help for the longest start of `words`, at least `shortest` words, that is a declared name or
 * alias or the first words of one: its usage and summary, and the commands under it. Undefined
 * when no such start is.
 */
function helpFor(commands: ReadonlyArray<DeclaredCommand>, words: ReadonlyArray<string>, shortest: number): string | undefined {
  for (let length = words.length; length >= Math.max(shortest, 1); length--) {
    const typed = words.slice(0, length);
    const named = (prefix: boolean) => commands.filter(({ command }) => commandNames(command).some(name => {
      const parts = name.split(" ");

      return (prefix ? parts.length > length : parts.length === length) && typed.every((word, index) => parts[index] === word);
    }));
    const [exact] = named(false);
    const under = named(true);

    if (exact === undefined && under.length === 0) {
      continue;
    }
    const columns = width();
    const usage = exact === undefined ? "<command>" : exact.command.usage;
    const sections = [`usage: office ${[...typed, ...(usage === undefined ? [] : [usage])].join(" ")}`];

    if (exact !== undefined) {
      sections.push(wrap(exact.command.summary, columns).join("\n"));
    }

    if (under.length > 0) {
      sections.push(["Commands:", ...table(under.map(({ command }) => ({ name: namesWithUsage(command), text: command.summary })), columns)].join("\n"));
    }

    return sections.join("\n\n");
  }
}

/**
 * Runs a package command from the words given, exactly as typed: the longest declared name that
 * starts them runs, with the rest as its arguments; `--help` or `-h` before `--`, or the first words
 * of names alone, print help instead. Any package problem, or a naming problem of the
 * matched command, fails it. A `run` handler gets standard output back; a `result` handler's text
 * is all the command writes there, and nothing when it fails.
 */
export const dispatchGathered = Effect.fn("directCommands.dispatchGathered")(function* (office: Office, load: Gathered, words: Array<string>, restore: Effect.Effect<void>, applied?: (owner: string) => AppliedCommand) {
  const requested = words.join(" ");

  // With the gate's problems, ownership conflicts too: no package loaded, so the command may be a typo.
  if (load.blocked) {
    return yield* new OfficeError({ message: `${requested}: unknown command, or a package command that can't run: no package loaded: ${problemLines(load.problems).join("; ")}` });
  }
  // --help or -h before `--` asks for help, which runs no handler; so does a group's words alone.
  const end = words.includes("--") ? words.indexOf("--") : words.length;
  const asked = words.slice(0, end).some(word => word === "--help" || word === "-h");
  const match = asked ? undefined : longestMatch(load.commands, words);
  const help = match ? undefined : asked ? helpFor(load.commands, words.slice(0, end).filter(word => word !== "--help" && word !== "-h"), 1) : helpFor(load.commands, words, words.length);

  if (help !== undefined) {
    yield* restore;
    yield* Console.log(help);

    return { found: true } satisfies Dispatch;
  }

  if (!match) {
    return { found: false, failures: problemLines(load.problems) } satisfies Dispatch;
  }
  const claimed = new Set(match.matches.flatMap(({ command }) => commandNames(command)));
  const names = new Set(load.names.filter(problem => claimed.has(problem.name)).map(problem => problem.message));
  const problems = [...problemLines(load.problems), ...names];

  if (problems.length) {
    return yield* new OfficeError({ message: `${match.name}: ${problems.join("; ")}` });
  }
  const [{ owner, command, settings = {} }] = match.matches;
  const inputs: CommandInputs = { selected: new Set(load.selected), ...(applied && { applied: applied(owner) }), office: officeInfo(office), machineData: machineData(office, owner), entries: load.entries, settings: structuredClone(settings), args: match.args, updateExcluded: yield* exclusionUpdate(office) };

  if (command.run) {
    yield* restore;
  }

  // A handler's failure is the command's one line.
  const result = yield* (command.result?.(inputs) ?? command.run?.(inputs) ?? Effect.void).pipe(
    Effect.catch(error => Effect.fail(error instanceof OfficeError ? error : new OfficeError({ message: error.message.replaceAll(/(?:\r\n?|\n)+/g, "; ") }))),
  );

  if (command.result) {
    // An untyped definition's handler can return anything.
    const exact = Schema.decodeUnknownResult(ExactText)(result);
    const text = Result.isSuccess(exact) ? Result.succeed(exact.success.exact) : Schema.decodeUnknownResult(Schema.String)(result);

    if (Result.isFailure(text)) {
      return yield* new OfficeError({ message: `${match.name}: its result must be text: ${text.failure.message}` });
    }
    yield* writeResult(text.success, { exact: Result.isSuccess(exact) });
  }

  return { found: true } satisfies Dispatch;
});
