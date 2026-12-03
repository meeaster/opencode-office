// `office settings get`: one package's applied settings, from the snapshot of the office --office
// names. It finds no office, so nothing is repaired, gathered or parsed on its way.
import { Effect, Option } from "effect";
import { Argument, Command } from "effect/cli";

import { canonicalJson, readAppliedSettings } from "../../sdk/applied-settings.ts";
import { OfficeFlagUse } from "../help.ts";
import { OfficeError } from "../office.ts";
import { missingFlag, OfficeFlag, write } from "./invocation.ts";

const get = Command.make(
  "get",
  { name: Argument.String("package") },
  ({ name }) => Effect.gen(function* () {
    const office = yield* OfficeFlag;

    if (Option.isNone(office)) {
      return yield* missingFlag(["office", "settings", "get"], "office");
    }
    const settings = yield* readAppliedSettings(office.value, name).pipe(Effect.mapError(error => new OfficeError({ message: error.message })));

    yield* write(`${canonicalJson(settings, 2)}\n`);
  }),
).pipe(
  Command.withDescription("write the package's settings the office last applied to stdout as JSON, read from its applied settings snapshot alone: no package is loaded and office.yaml isn't read, so --office is required"),
  Command.withShortDescription("write the package's settings the office last applied to stdout as JSON"),
  Command.annotate(OfficeFlagUse, "required"),
);

export const settingsCommand = Command.make("settings").pipe(
  Command.withDescription("the settings packages were last applied with"),
  Command.withSubcommands([get]),
  Command.withGlobalFlags([OfficeFlag]),
  Command.annotate(OfficeFlagUse, "required"),
);
