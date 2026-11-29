// `office tools postinstall`: the host tool postinstall scripts the packages declare.
import { Effect, Option } from "effect";
import { Argument, Command, Flag } from "effect/cli";

import { runToolPostinstalls } from "../features/tools/postinstall.ts";
import { gatherPackages, problemLines } from "../gather.ts";
import { plainPromise } from "../lib/plain.ts";
import { OfficeError } from "../office.ts";
import { commandOffice, exitStatus, inReader, OfficeFlag } from "./invocation.ts";

const postinstallCommand = Command.make(
  "postinstall",
  {
    owner: Argument.String("package").pipe(Argument.withDescription("only this package's scripts"), Argument.optional),
    force: Flag.Boolean("force").pipe(Flag.withoutNegation, Flag.withDescription("rerun scripts that already ran"), Flag.withDefault(false)),
  },
  ({ owner, force }) => inReader(Effect.gen(function* () {
    const office = yield* commandOffice;
    const gathered = yield* plainPromise(() => gatherPackages(office));

    if (!gathered.complete) return yield* new OfficeError(`packages didn't load, so no postinstall ran: ${problemLines(gathered.problems).join("; ") || `not loaded: ${[...gathered.unread].join(", ")}`}; fix them and run office sync`);

    const failed = yield* plainPromise(() => runToolPostinstalls(office, gathered.packages, { owner: Option.getOrUndefined(owner), force }));

    if (failed.size > 0) yield* exitStatus(1);
  })),
).pipe(Command.withDescription("run pending host tool postinstall scripts; --force reruns them"));

export const toolsCommand = Command.make("tools").pipe(
  Command.withDescription("the host tools packages declare"),
  Command.withSubcommands([postinstallCommand]),
  Command.withGlobalFlags([OfficeFlag]),
);
