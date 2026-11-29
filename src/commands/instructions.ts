// `office instructions`: the guidance a session gets, from the office package's plugin code, a
// running OpenCode server's stored entries, or the text packages add to every session.
import { Console, Effect, Option } from "effect";
import { Argument, CliError, Command, Flag } from "effect/cli";
import { resolve } from "node:path";

import { officeInstructions } from "../../packages/office/plugin/instructions.ts";
import { divertStdout, writeResult } from "../command-stdout.ts";
import { httpClient } from "../lib/http.ts";
import { plain, plainPromise } from "../lib/plain.ts";
import { packageSessionText } from "../loader/lifecycle/session.ts";
import { commandOffice, inReader, Invocation, OfficeFlag } from "./invocation.ts";
import { sessionInstructions } from "./session-instructions.ts";

const refused = (message: string) => Effect.fail(new CliError.ValidationError({ message }));

export const instructionsCommand = Command.make(
  "instructions",
  {
    folder: Argument.Directory("folder").pipe(Argument.withDescription("print the office guidance a session started in <folder> gets; the office's folder by default"), Argument.optional),
    session: Flag.String("session").pipe(Flag.withMetavar("id"), Flag.withDescription("print each stored instruction entry from a running OpenCode server"), Flag.optional),
    packages: Flag.Boolean("packages").pipe(
      Flag.withoutNegation,
      Flag.withDescription("print the text packages add to every new OpenCode and Claude Code session, from the settings the last sync applied"),
      Flag.withDefault(false),
    ),
  },
  ({ folder, session, packages }) => inReader(Effect.gen(function* () {
    const flag = Option.getOrUndefined(yield* OfficeFlag);

    if (packages) {
      // Without a published package set (and so outside a reader) no package adds text.
      if ((yield* Invocation).reader === undefined) return;

      // Whatever the packages print while they load goes to standard error; only the text is output.
      yield* plain(divertStdout);
      const office = yield* commandOffice;
      const text = yield* plainPromise(() => packageSessionText(office));

      return yield* plain(() => writeResult(text));
    }

    const text = Option.isSome(session)
      ? yield* commandOffice.pipe(Effect.flatMap(office => sessionInstructions(office, session.value)), Effect.provide(httpClient))
      : yield* plain(() => officeInstructions(Option.getOrElse(folder, () => resolve(flag ?? process.cwd()))));

    if (text !== "") yield* Console.log(text);
  })),
).pipe(
  Command.validate(({ folder, session, packages }) => {
    if (packages && (Option.isSome(folder) || Option.isSome(session))) return refused("--packages prints the packages' text alone: it takes no folder and no --session");

    return Option.isSome(folder) && Option.isSome(session) ? refused("--session reads a running session's entries: it takes no folder") : Effect.void;
  }),
  Command.withDescription("print the office guidance a session started in a folder gets, a running session's stored instruction entries (--session), or the text packages add to every new session (--packages)"),
  Command.withGlobalFlags([OfficeFlag]),
);
