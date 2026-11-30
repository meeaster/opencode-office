import { OfficeError } from "./office.ts";
import type { PackageManifest } from "./loader/sources/manifest-schema.ts";

/**
 * The first words of the CLI's own commands (src/cli.ts declares them; a test keeps the two equal),
 * with help and version: no package command starts with one.
 */
export const reservedWords: readonly string[] = ["help", "version", "init", "setup", "executor", "secrets", "settings", "sync", "packages", "check", "refresh", "instructions", "context", "up", "down", "pin", "pair", "gui", "bump", "upgrade-tools", "update", "env", "host-agent-cli-update"];

/** The CLI's commands under a first word packages may use too: packages can name others under it. */
export const reservedSubcommands: readonly (readonly [string, string])[] = [["opencode", "inspect"], ["tools", "postinstall"]];

const reserved = new Set(reservedWords);

/** A command a package declares, with its name; the definition's schema checked it. */
export type RegisteredCommand = PackageManifest["commands"][string] & { name: string };

/** The commands a definition declares, in order. */
export function declaredCommands(manifest: Pick<PackageManifest, "commands">): RegisteredCommand[] {
  return Object.entries(manifest.commands).map(([name, command]) => ({ name, ...command }));
}

/** Whether `word` is a first word the CLI keeps for its own commands, so no package command starts with it. */
export function reservedWord(word: string) {
  return reserved.has(word);
}

function coreSubcommand(first: string, second: string | undefined) {
  return reservedSubcommands.some(([family, name]) => family === first && name === second);
}

/** A command's name followed by its aliases. */
export function commandNames(command: Pick<RegisteredCommand, "name" | "aliases">) {
  return [command.name, ...command.aliases];
}

/** A command a package registered in this run. */
export type OwnedCommand = { owner: string; command: Pick<RegisteredCommand, "name" | "aliases"> };

/** A name or alias that can't run: `name` is the offending name, `owners` the packages that claim it. */
export type NameProblem = { name: string; owners: string[]; message: string };

/**
 * The naming rule for the commands registered in one run: each name or alias has one owner, and
 * none takes a core command's name or a name under it.
 */
export function nameProblems(commands: OwnedCommand[]): NameProblem[] {
  const owners = new Map<string, string>();
  const problems: NameProblem[] = [];

  for (const { owner, command } of commands) {
    for (const name of commandNames(command)) {
      const first = owners.get(name);
      const [family, action] = name.split(" ");

      if (first === owner) problems.push({ name, owners: [owner], message: `command ${name} claimed twice by package ${owner}` });
      else if (first) problems.push({ name, owners: [first, owner], message: `command ${name} claimed by both package ${first} and package ${owner}` });
      else if (reservedWord(family) || coreSubcommand(family, action)) problems.push({ name, owners: [owner], message: `package ${owner}: command ${name} is reserved` });
      owners.set(name, owner);
    }
  }

  return problems;
}

/** A command line's `--office` folder, and its other words in order. */
export type CommandLine = { office?: string; words: string[] };

/**
 * The words of a command line, as given, with `--office <dir>` taken out, before any parsing. Only
 * tokens before `--` are the CLI's: `--` and every token after it are words as they are. Throws for
 * `--office` before `--` without a value or with one that starts with a dash, whatever the command
 * (`--office=<dir>` takes any).
 */
export function commandWords(args: readonly string[]): CommandLine {
  const words: string[] = [];
  let office: string | undefined;
  let problem: string | undefined;
  let index = 0;

  for (; index < args.length && args[index] !== "--"; index++) {
    const token = args[index];
    const value = args[index + 1];

    if (token.startsWith("--office=")) office = token.slice("--office=".length);
    else if (token !== "--office") words.push(token);
    else if (value === undefined) problem ??= "option --office needs a folder: --office <dir>";
    else if (value.startsWith("-")) problem ??= `option --office is ambiguous: ${value} starts with a dash; to name such a folder, use --office=${value}`;
    else office = args[++index];
  }

  if (problem !== undefined) throw new OfficeError({ message: problem });

  return { office, words: [...words, ...args.slice(index)] };
}

/**
 * A package command's words, when the first word isn't one of the CLI's own commands: every word
 * but `--office <dir>` before `--` is the package's, flags such as `--help` and `--verbose` too.
 * Undefined for the CLI's own commands and subcommands, and for a line that starts with a flag.
 */
export function packageRoute(args: readonly string[]): CommandLine | undefined {
  const route = commandWords(args);
  const [first, second] = route.words;

  if (first === undefined || first.startsWith("-") || reservedWord(first) || coreSubcommand(first, second)) return;

  return route;
}
