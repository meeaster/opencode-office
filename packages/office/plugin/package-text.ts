// What the office's packages add to every session (a definition's `session`), as `office
// instructions --packages` prints it: the plugin asks the `office` on the server's PATH once per
// session, so the text reflects the settings the last sync applied and files as they are then.
// The plugin never loads another package's code itself.
import { Effect } from "effect";
import { runOffice } from "./office-command.ts";

/** The packages' session text for the office at `office`, or "" when there is none or it can't be read (logged). */
export const packageText = Effect.fn("office.packageText")(function* (office: string) {
  const finished = yield* runOffice(office, ["instructions", "--packages"]);

  if (finished === undefined) {
    yield* Effect.logError("office plugin: no office on PATH, so sessions get no package text");

    return "";
  }

  if (finished.stderr.trim()) yield* Effect.logError(`office plugin: office instructions --packages: ${finished.stderr.trim()}`);

  return finished.status === 0 ? finished.stdout.trim() : "";
});
