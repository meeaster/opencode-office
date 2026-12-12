import { Context, Effect, Option } from "effect";
import { CliError, Flag, GlobalFlag } from "effect/cli";

import { Desired } from "../desired.ts";
import { home as homeFolder } from "../lib/env.ts";
import { OfficeError } from "../office-error.ts";
import type { Office } from "../office.ts";
import { reported } from "../report/index.ts";
import type { Reporter } from "../report/index.ts";

/** `--office <dir>`: every command that acts on an office takes it, anywhere on the line. */
export const OfficeFlag = GlobalFlag.Setting("office")({
  flag: Flag.String("office").pipe(
    Flag.withMetavar("dir"),
    Flag.withDescription("the office root; by default the office at or above the current folder"),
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

export class Invocation extends Context.Service<Invocation, { readonly projectDir: string; readonly launcherRevision?: string }>()("office/Invocation") {}

export const commandProject = Effect.gen(function* () {
  const desired = yield* Effect.serviceOption(Desired);
  if (Option.isNone(desired)) {
    return yield* new OfficeError({ message: "This command requires an evaluated office project" });
  }
  return desired.value;
});

export const commandOffice = commandProject.pipe(Effect.map(project => project.office));

/** A flag this command needs that wasn't given, refused as the parser refuses a missing one. */
export function missingFlag(commandPath: ReadonlyArray<string>, option: string) {
  return Effect.fail(new CliError.ShowHelp({ commandPath, errors: [new CliError.MissingOption({ option })] }));
}

export const write = (text: string) => Effect.sync(() => {
  process.stdout.write(text);
});

export const exitStatus = (status: number) => Effect.sync(() => {
  process.exitCode = status;
});

/** What progress commands show first: the office and its folder. */
function officeContext(office: Office, home: string): string {
  const dir = office.dir === home || office.dir.startsWith(`${home}/`) ? `~${office.dir.slice(home.length)}` : office.dir;

  return `office ${office.name} · ${dir}`;
}

/** Runs `body` with a reporter (`reported`), which shows the office and its folder first. */
export function withReporter<R>(command: Parameters<typeof reported>[0], office: Office, body: (reporter: Reporter) => Effect.Effect<void, OfficeError, R>, options: { verbose?: boolean }) {
  return Effect.gen(function* () {
    const home = yield* homeFolder;

    yield* reported(command, officeContext(office, home), body, options);
  });
}
