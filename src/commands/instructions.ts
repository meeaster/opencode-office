// `office instructions`: the guidance a session gets, from the office package's plugin code, or a
// running OpenCode server's stored entries.
import { Console, Effect, Option } from "effect";
import { Argument, CliError, Command, Flag } from "effect/cli";
import { resolve } from "node:path";

import { officeInstructions } from "../../packages/office/plugin/instructions.ts";
import { commandOffice, inReader, OfficeFlag } from "./invocation.ts";
import { sessionInstructions } from "./session-instructions.ts";

export const instructionsCommand = Command.make(
  "instructions",
  {
    folder: Argument.Directory("folder").pipe(Argument.withDescription("print the office guidance a session started in <folder> gets; the office's folder by default"), Argument.optional),
    session: Flag.String("session").pipe(Flag.withMetavar("id"), Flag.withDescription("print each stored instruction entry from a running OpenCode server"), Flag.optional),
  },
  ({ folder, session }) => inReader(Effect.gen(function* () {
    const flag = Option.getOrUndefined(yield* OfficeFlag);
    const text = Option.isSome(session)
      ? yield* commandOffice.pipe(Effect.flatMap(office => sessionInstructions(office, session.value)))
      : yield* officeInstructions(Option.getOrElse(folder, () => resolve(flag ?? process.cwd())));

    if (text !== "") {
      yield* Console.log(text);
    }
  })),
).pipe(
  Command.validate(({ folder, session }) => Option.isSome(folder) && Option.isSome(session)
    ? Effect.fail(new CliError.ValidationError({ message: "--session reads a running session's entries: it takes no folder" }))
    : Effect.void),
  Command.withDescription("print the office guidance a session started in a folder gets, or a running session's stored instruction entries (--session)"),
  Command.withGlobalFlags([OfficeFlag]),
);
