import { Console, Effect, Layer, Option, Predicate } from "effect";
import { Argument, CliConfig, CliOutput, Command, Flag, GlobalFlag } from "effect/cli";

import { updateCommand } from "../commands/update.ts";
import { presenter } from "../help.ts";
import { machineFile } from "../machine-file.ts";
import { discoverProject, installProject } from "../project/install.ts";
import { readReceipt } from "../project/receipt.ts";
import { init } from "./init.ts";

export const launcherHelp = `Launcher commands:

  init <dir> [--name <name>]        Create a typed office on Git main
  install [--resolve] [--install-deps]
                                    Restore the lock or resolve reviewed changes
  packages update [collection…]     Update Git resolutions in the project lock
  settings get <package>            Read the last applied settings
  status [--json]                   Inspect installation, sync, tools and containers
  up [--upgrade] [--verbose]        Start synced services, optionally applying upgrades
  down                              Run package down hooks, then stop Compose
  sync --release-machine            Remove matching machine files and consent
  update [--check]                  Check or replace the launcher
  --version                         Show launcher revision, Bun and protocols`;

export const usage = `Usage: office [--office <dir>] <command>

${launcherHelp}

  setup                             Install frozen and configure this machine
  refresh                           Update collections before loading the project

For the first install or setup, name the project with --office <dir>.
Run office --help in an installed office to see its project commands.`;

export const installationRoot = Effect.fn("launcher.installationRoot")(function* (office: string | undefined) {
  const dir = yield* discoverProject(office ?? process.cwd(), office !== undefined);
  if (office === undefined) {
    yield* readReceipt(dir);
  }
  return dir;
});

const create = Command.make("init", {
  dir: Argument.String("dir"),
  name: Flag.String("name").pipe(Flag.optional),
}, ({ dir, name }) => Effect.gen(function* () {
  const created = yield* init(dir, Option.getOrUndefined(name));
  yield* Console.log(`created the office in ${created.dir}\n${created.nextSteps}`);
})).pipe(Command.withDescription("Create a typed office in a missing or empty directory"));

export function bootstrap(words: Array<string>, office: string | undefined) {
  const install = Command.make("install", {
    resolve: Flag.Boolean("resolve").pipe(Flag.withoutNegation, Flag.withDefault(false), Flag.withDescription("resolve reviewed manifest changes and write the lock")),
    installDeps: Flag.Boolean("install-deps").pipe(Flag.withoutNegation, Flag.withDefault(false), Flag.withDescription("install verified mise and Socket Firewall in office's host-tools if they are missing, without asking")),
  }, ({ resolve, installDeps }) => Effect.gen(function* () {
    const dir = yield* installationRoot(office);
    yield* installProject(dir, { resolve, installDeps });
    yield* Console.log(`installed the office in ${dir}`);
  })).pipe(Command.withDescription(`Install project dependencies from pnpm-lock.yaml, with the pnpm ${machineFile} names, behind Socket Firewall`));

  const update = Command.make("update", {
    names: Argument.String("collection").pipe(Argument.variadic()),
  }, ({ names }) => Effect.gen(function* () {
    const dir = yield* discoverProject(office ?? process.cwd(), office !== undefined);
    yield* installProject(dir, { update: names });
    yield* Console.log(`updated the office in ${dir}`);
  })).pipe(Command.withDescription("Update Git resolutions and install the reviewed project"));

  const root = Command.make("office").pipe(Command.withSubcommands([
    create, install, Command.make("packages").pipe(Command.withSubcommands([update])), updateCommand,
  ]));
  return Command.runWith(root, { version: "" })(words).pipe(
    Effect.provide(Layer.merge(CliConfig.layer({ builtIns: [GlobalFlag.Help] }), CliOutput.layerPresenter(presenter(root)))),
    Effect.as(0),
    Effect.catchTag("ShowHelp", ({ errors }) => Effect.succeed(errors.length === 0 ? 0 : errors.some(Predicate.isTagged("UnknownSubcommand")) ? 2 : 1)),
  );
}
