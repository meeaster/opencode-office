import { Effect, Layer, Predicate } from "effect";
import { CliConfig, CliError, CliOutput, Command, GlobalFlag } from "effect/cli";

import { presenter, usageErrorText } from "../help.ts";
import { bumpCommand } from "./bump.ts";
import { checkCommand } from "./check/run.ts";
import { contextCommand } from "./context.ts";
import { envCommand } from "./env.ts";
import { executorCommand } from "./executor.ts";
import { guiCommand } from "./gui.ts";
import { instructionsCommand } from "./instructions.ts";
import { exitStatus, Invocation } from "./invocation.ts";
import { opencodeCommand } from "./opencode.ts";
import { pairCommand } from "./pair.ts";
import { planCommand } from "./plan.ts";
import { pinCommand } from "./pin.ts";
import { refreshCommand } from "./refresh.ts";
import { setupCommand } from "./setup.ts";
import { syncCommand } from "./sync.ts";
import { toolsCommand } from "./tools.ts";
import { typecheckCommand } from "./typecheck.ts";
import { upgradeToolsCommand } from "./upgrade.ts";

const projectCommands = [
  typecheckCommand, planCommand, setupCommand, syncCommand, checkCommand, refreshCommand, executorCommand,
  instructionsCommand, opencodeCommand, contextCommand,
  pinCommand, pairCommand, guiCommand, bumpCommand, toolsCommand, upgradeToolsCommand, envCommand,
] as const;
export const office = Command.make("office").pipe(
  Command.withDescription("Commands for this installed office. Use office <command> --help for details."),
  Command.withSubcommands(projectCommands),
);

export function supportsProjectCommand(name: string) {
  return projectCommands.some(command => command.name === name);
}

const projectOutput = Layer.mergeAll(CliConfig.layer({ builtIns: [GlobalFlag.Help] }), CliOutput.layerPresenter(presenter(office)));

/** Runs only commands from the installed parser, never a published reader. */
export function runProjectCommand(args: ReadonlyArray<string>, projectDir: string, launcherRevision?: string) {
  return Command.runWith(office, { version: "" })(args).pipe(
    Effect.provideService(Invocation, { projectDir, launcherRevision }),
    Effect.provide(projectOutput),
    Effect.catchTag("ShowHelp", usageStatus),
  );
}

function usageStatus({ errors }: CliError.ShowHelp) {
  return errors.length === 0 ? Effect.void : exitStatus(errors.some(Predicate.isTagged("UnknownSubcommand")) ? 2 : 1);
}

/** What the parser would say about `words` as an unknown command, then `hint`. */
export function unknownCommandText(words: ReadonlyArray<string>, hint: string): string {
  return usageErrorText([new CliError.UnknownSubcommand({ subcommand: words.join(" "), parent: ["office"], suggestions: [] })], ["office"], hint);
}
