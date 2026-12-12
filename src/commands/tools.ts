// `office tools postinstall`: the host tool postinstall scripts the packages declare.
import { Effect, Option } from "effect";
import { Argument, Command, Flag } from "effect/cli";

import { runToolPostinstalls } from "../features/tools/postinstall.ts";
import { commandProject, exitStatus, OfficeFlag } from "./invocation.ts";

const postinstallCommand = Command.make(
  "postinstall",
  {
    owner: Argument.String("package").pipe(Argument.withDescription("only this package's scripts"), Argument.optional),
    force: Flag.Boolean("force").pipe(Flag.withoutNegation, Flag.withDescription("rerun scripts that already ran"), Flag.withDefault(false)),
  },
  ({ owner, force }) => Effect.gen(function* () {
    const { office, gather } = yield* commandProject;
    const failed = yield* runToolPostinstalls(office, gather.packages, { owner: Option.getOrUndefined(owner), force });

    if (failed.size > 0) {
      yield* exitStatus(1);
    }
  }),
).pipe(Command.withDescription("run pending host tool postinstall scripts; --force reruns them"));

export const toolsCommand = Command.make("tools").pipe(
  Command.withDescription("the host tools packages declare"),
  Command.withSubcommands([postinstallCommand]),
  Command.withGlobalFlags([OfficeFlag]),
);
