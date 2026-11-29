// `office opencode inspect`: the office-local OpenCode config and plugin sources on disk.
import { Console, Effect, Option } from "effect";
import { Argument, Command } from "effect/cli";
import { resolve } from "node:path";

import { inspect } from "../features/opencode/inspect.ts";
import { plain } from "../lib/plain.ts";
import { inReader, OfficeFlag } from "./invocation.ts";

const inspectCommand = Command.make(
  "inspect",
  { folder: Argument.String("folder").pipe(Argument.withDescription("relative to --office's folder, or the current one; that folder by default"), Argument.optional) },
  ({ folder }) => inReader(Effect.gen(function* () {
    const office = Option.getOrUndefined(yield* OfficeFlag);

    yield* Console.log((yield* plain(() => inspect(resolve(office ?? ".", Option.getOrElse(folder, () => ".")), office))).join("\n"));
  })),
).pipe(Command.withDescription("list office-local native config and plugin sources on disk (offline)"));

export const opencodeCommand = Command.make("opencode").pipe(
  Command.withDescription("the office's OpenCode configuration"),
  Command.withSubcommands([inspectCommand]),
  Command.withGlobalFlags([OfficeFlag]),
);
