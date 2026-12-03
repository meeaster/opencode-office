// office's help and usage errors, generated from the command declarations (effect/cli): plain text
// fitted to the terminal, help on standard output and a usage error on standard error.
import { Console, Context, Match, Option } from "effect";
import { CliError, Completions } from "effect/cli";
import type { CliOutput, Command, HelpDoc } from "effect/cli";

import { table, width, wrap } from "./help-layout.ts";

/** The flags every command has, which only the root's help lists. */
const builtIn = new Set(["help", "version", "completions"]);

/**
 * How a command takes the one global `--office` flag, for its help: `required` where it doesn't look
 * for the office and must be told its folder, `unused` where it acts on no existing office (accepted
 * there, as everywhere, but not offered). effect/cli refuses a second `--office` on a command path, so
 * these commands share the optional global one and say how they take it here.
 */
export const OfficeFlagUse = Context.Reference<"optional" | "required" | "unused">("office/OfficeFlagUse", { defaultValue: () => "optional" });

/** `flags` as this command takes them: `--office` per its `OfficeFlagUse`. */
function asTaken(flags: ReadonlyArray<HelpDoc.FlagDoc>, use: "optional" | "required" | "unused"): Array<HelpDoc.FlagDoc> {
  return flags.flatMap(flag => {
    if (flag.name !== "office" || use === "optional") {
      return [flag];
    }

    return use === "unused" ? [] : [{ ...flag, required: true, description: Option.some("the office's folder") }];
  });
}

function flagValue(flag: HelpDoc.FlagDoc): string {
  if (flag.type === "boolean") {
    return "";
  }

  return flag.type.startsWith("<") ? ` ${flag.type}` : ` <${flag.type}>`;
}

function flagName(flag: HelpDoc.FlagDoc): string {
  return [`--${flag.name}`, ...flag.aliases].join(", ") + flagValue(flag);
}

function flagUsage(flag: HelpDoc.FlagDoc): string {
  const text = `--${flag.name}${flagValue(flag)}`;

  return flag.required ? text : `[${text}]`;
}

function argumentUsage(arg: { name: string; required: boolean; variadic: boolean }): string {
  const text = `<${arg.name}>${arg.variadic ? "..." : ""}`;

  return arg.required ? text : `[${text}]`;
}

/** The commands under `descriptor` that run, each with its words from `prefix` and its arguments. */
function commandRows(descriptor: Completions.CommandDescriptor, prefix: ReadonlyArray<string>): Array<{ name: string; text: string }> {
  return descriptor.subcommands.flatMap(sub => {
    const path = [...prefix, sub.name];

    if (sub.subcommands.length > 0) {
      return commandRows(sub, path);
    }

    return [{ name: [...path, ...sub.arguments.map(argumentUsage)].join(" "), text: sub.description ?? "" }];
  });
}

function descriptorAt(root: Command.Command.Any, commandPath: ReadonlyArray<string>): Completions.CommandDescriptor | undefined {
  let descriptor: Completions.CommandDescriptor | undefined = Completions.fromCommand(root);

  for (const name of commandPath.slice(1)) {
    descriptor = descriptor?.subcommands.find(sub => sub.name === name);
  }

  return descriptor;
}

/** The help for the command at `doc.commandPath`: its usage, description, arguments, commands and flags. */
export function helpText(root: Command.Command.Any, doc: HelpDoc.HelpDoc): string {
  const columns = width();
  const commandPath = doc.commandPath ?? [root.name];
  const atRoot = commandPath.length === 1;
  const flags = asTaken([...doc.flags, ...(doc.inheritedFlags ?? []), ...(doc.globalFlags ?? []).filter(flag => atRoot || !builtIn.has(flag.name))], Context.get(doc.annotations, OfficeFlagUse));
  const commands = doc.subcommands === undefined ? [] : commandRows(descriptorAt(root, commandPath) ?? { name: "", description: undefined, flags: [], arguments: [], subcommands: [] }, atRoot ? [] : commandPath.slice(1));
  const words = [...commandPath, ...(commands.length > 0 ? ["<command>"] : []), ...(doc.args ?? []).map(argumentUsage), ...(atRoot ? [] : flags.map(flagUsage))];
  const sections = [wrap(`usage: ${words.join(" ")}`, columns).join(`\n${" ".repeat(`usage: ${commandPath.join(" ")} `.length)}`)];

  if (doc.description !== "") {
    sections.push(wrap(doc.description, columns).join("\n"));
  }

  const described = (doc.args ?? []).filter(arg => Option.isSome(arg.description));

  if (described.length > 0) {
    sections.push(["Arguments:", ...table(described.map(arg => ({ name: argumentUsage({ ...arg, required: true }), text: Option.getOrElse(arg.description, () => "") })), columns)].join("\n"));
  }

  if (commands.length > 0) {
    sections.push(["Commands:", ...table(commands, columns)].join("\n"));
  }

  if (flags.length > 0) {
    sections.push(["Flags:", ...table(flags.map(flag => ({ name: flagName(flag), text: Option.getOrElse(flag.description, () => "") })), columns)].join("\n"));
  }

  return sections.join("\n\n");
}

/** Typed text with its control characters written out, so a word given can't start a line of its own. */
function escaped(text: string): string {
  return text.replaceAll(/[\u0000-\u001f\u007f]/g, character => `\\x${character.charCodeAt(0).toString(16).padStart(2, "0")}`);
}

/** The parser's message for `error`, with the words the user typed in it escaped. */
const message = (error: CliError.CliError): string => Match.value(error).pipe(
  Match.tag("UnrecognizedOption", ({ option, command, suggestions }) => new CliError.UnrecognizedOption({ option: escaped(option), command, suggestions }).message),
  Match.tag("UnknownSubcommand", ({ subcommand, parent, suggestions }) => new CliError.UnknownSubcommand({ subcommand: escaped(subcommand), parent, suggestions }).message),
  Match.tag("InvalidValue", ({ option, value, expected, kind }) => new CliError.InvalidValue({ option, value: escaped(value), expected, kind }).message),
  Match.orElse(other => other.message),
);

/** A usage error: the parser's words for each problem, and where the command's help is. */
export function usageErrorText(errors: ReadonlyArray<CliError.CliError>, commandPath: ReadonlyArray<string>, hint = ""): string {
  return [...errors.map(error => `office: ${message(error)}`), `see ${commandPath.join(" ")} --help${hint}`].join("\n");
}

/** Prints help and usage errors for the command tree under `root`. */
export function presenter(root: Command.Command.Any): CliOutput.Presenter {
  return {
    present: event => Match.valueTags(event, {
      Help: ({ helpDoc }) => Console.log(helpText(root, helpDoc)),
      InvalidInvocation: ({ errors, commandPath }) => Console.error(usageErrorText(errors, commandPath)),
      Version: ({ name, version }) => Console.log(`${name} ${version}`),
    }),
  };
}
