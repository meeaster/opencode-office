// `office env host-service`: what a host service's unit runs first, so it starts with the recorded
// installer's environment.
import { Effect, Option } from "effect";
import { Argument, CliError, Command } from "effect/cli";
import { isAbsolute } from "node:path";

import { serviceEnvironment } from "../features/machine/record.ts";
import { OfficeFlagUse } from "../help.ts";
import { missingFlag, OfficeFlag, write } from "./invocation.ts";

const hostServiceCommand = Command.make("host-service", { name: Argument.String("name") }, ({ name }) => Effect.gen(function* () {
  const office = yield* OfficeFlag;

  if (Option.isNone(office)) {
    return yield* missingFlag(["office", "env", "host-service"], "office");
  }

  if (!isAbsolute(office.value)) {
    return yield* Effect.fail(new CliError.ShowHelp({
      commandPath: ["office", "env", "host-service"],
      errors: [new CliError.InvalidValue({ option: "office", value: office.value, expected: "an absolute folder", kind: "flag" })],
    }));
  }

  yield* write(yield* serviceEnvironment({ name, dir: office.value }));
})).pipe(
  Command.withDescription("unit startup: print the recorded installer's verified environment, or nothing if it does not own the machine; --office must be absolute"),
  Command.annotate(OfficeFlagUse, "required"),
);

export const envCommand = Command.make("env").pipe(
  Command.withDescription("the environment the office's host services start with"),
  Command.withSubcommands([hostServiceCommand]),
  Command.withGlobalFlags([OfficeFlag]),
  Command.annotate(OfficeFlagUse, "required"),
);
