// Session guidance for the applied office.
import { Effect, Option, Schema } from "effect";
import { officeRootAt, readAppliedSettingsAs } from "@office/core/sdk/applied-settings";

const Settings = Schema.Struct({ text: Schema.String });

/** What a session started in `folder` is told about its office, or "" outside an office. */
export const officeInstructions = Effect.fn("office.officeInstructions")(function* (folder: string) {
  const dir = yield* officeRootAt(folder);

  if (Option.isNone(dir)) {
    return "";
  }

  return (yield* readAppliedSettingsAs(dir.value, "office", Settings)).text;
});
