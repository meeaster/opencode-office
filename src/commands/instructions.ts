// `office instructions`: the guidance a session gets, from the office package's plugin code, or a
// running OpenCode server's stored entries.
import { Console, Effect, Option } from "effect";
import { Argument, CliError, Command, Flag } from "effect/cli";
import { resolve } from "node:path";

import { officeInstructions } from "../../packages/office/plugin/instructions.ts";
import { readCompleted } from "../typed-publication/record.ts";
import { Invocation, OfficeFlag } from "./invocation.ts";
import { sessionInstructions } from "./session-instructions.ts";

export const instructionsCommand = Command.make(
  "instructions",
  {
    folder: Argument.String("folder").pipe(Argument.withDescription("print the office guidance a session started in <folder> gets; the office's folder by default"), Argument.optional),
    session: Flag.String("session").pipe(Flag.withMetavar("id"), Flag.withDescription("print each stored instruction entry from a running OpenCode server"), Flag.optional),
  },
  ({ folder, session }) => Effect.gen(function* () {
    const { projectDir } = yield* Invocation;
    const text = Option.isSome(session)
      ? yield* sessionInstructions((yield* readCompleted(projectDir)).office, session.value)
      : yield* officeInstructions(resolve(projectDir, Option.getOrElse(folder, () => ".")));

    if (text !== "") {
      yield* Console.log(text);
    }
  }),
).pipe(
  Command.validate(({ folder, session }) => Option.isSome(folder) && Option.isSome(session)
    ? Effect.fail(new CliError.ValidationError({ message: "--session reads a running session's entries: it takes no folder" }))
    : Effect.void),
  Command.withDescription("print the office guidance a session started in a folder gets, or a running session's stored instruction entries (--session)"),
  Command.withGlobalFlags([OfficeFlag]),
);
