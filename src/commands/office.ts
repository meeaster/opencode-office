// The `office` command and its subcommands, declared with effect/cli. src/cli.ts loads this module
// only for a command of the CLI's own, so a worker or a package command doesn't load the parser.
import * as BunServices from "@effect/platform-bun/BunServices";
import { Console, Effect, Layer, Predicate } from "effect";
import { CliConfig, CliError, CliOutput, Command, Flag, GlobalFlag } from "effect/cli";

import type { Reader } from "../direct-commands.ts";
import { presenter, usageErrorText } from "../help.ts";
import { version } from "../tool.ts";
import { opencodeUpgradeCommand } from "./opencode-upgrade.ts";
import { bumpCommand } from "./bump.ts";
import { checkCommand } from "./check/run.ts";
import { downCommand, upCommand } from "./compose.ts";
import { contextCommand } from "./context.ts";
import { envCommand } from "./env.ts";
import { executorCommand } from "./executor.ts";
import { guiCommand } from "./gui.ts";
import { initCommand } from "./init.ts";
import { instructionsCommand } from "./instructions.ts";
import { exitStatus, Invocation } from "./invocation.ts";
import { opencodeCommand } from "./opencode.ts";
import { pairCommand } from "./pair.ts";
import { pinCommand } from "./pin.ts";
import { packagesCommand } from "./pins.ts";
import { refreshCommand } from "./refresh.ts";
import { secretsCommand } from "./secrets.ts";
import { settingsCommand } from "./settings.ts";
import { setupCommand } from "./setup.ts";
import { syncCommand } from "./sync.ts";
import { toolsCommand } from "./tools.ts";
import { updateCommand } from "./update.ts";
import { upgradeToolsCommand } from "./upgrade.ts";

/** The office command and its subcommands, in the order help lists them. */
export const office = Command.make("office").pipe(
  Command.withDescription("Initialize, sync, check and run an office. Commands other than init and update act on the office in the current folder or above it, or --office; office <command> --help describes one."),
  Command.withSubcommands([
    initCommand,
    setupCommand,
    executorCommand,
    secretsCommand,
    settingsCommand,
    syncCommand,
    packagesCommand,
    checkCommand,
    refreshCommand,
    instructionsCommand,
    opencodeCommand,
    contextCommand,
    upCommand,
    downCommand,
    pinCommand,
    pairCommand,
    guiCommand,
    bumpCommand,
    toolsCommand,
    upgradeToolsCommand,
    updateCommand,
    envCommand,
    opencodeUpgradeCommand,
  ]),
);

// From a checkout the version comes from git, so it is read only when asked for; an action gets no services.
const Version = GlobalFlag.Action({
  flag: Flag.Boolean("version").pipe(Flag.withoutNegation, Flag.withDescription("print the version and the commit this office was built from"), Flag.withDefault(false)),
  run: () => version().pipe(Effect.flatMap(Console.log), Effect.provide(BunServices.layer), Effect.orDie),
});

const output = Layer.mergeAll(CliConfig.layer({ builtIns: [GlobalFlag.Help, Version, GlobalFlag.Completions] }), CliOutput.layerPresenter(presenter(office)));

/**
 * Runs `args` as one of the CLI's own commands in this process, the first one or a reader bound to
 * `reader`'s set. The parser prints a usage error itself: it exits 2 for an unknown command and 1
 * otherwise; the command's own failure is left to the caller.
 */
export function runCommand(args: readonly string[], reader: Reader | undefined) {
  return Command.runWith(office, { version: "" })(args).pipe(
    Effect.provideService(Invocation, { reader, args }),
    Effect.provide(output),
    Effect.catchTag("ShowHelp", ({ errors }) => (errors.length === 0 ? Effect.void : exitStatus(errors.some(Predicate.isTagged("UnknownSubcommand")) ? 2 : 1))),
  );
}

/** What the parser would say about `words` as an unknown command, then `hint`. */
export function unknownCommandText(words: readonly string[], hint: string): string {
  return usageErrorText([new CliError.UnknownSubcommand({ subcommand: words.join(" "), parent: ["office"], suggestions: [] })], ["office"], hint);
}
