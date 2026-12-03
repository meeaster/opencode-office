import { join } from "node:path";
import { Effect } from "effect";

import { OfficeError } from "../../office.ts";
import { machineFolders } from "../machine/paths.ts";
import { UserSystemd } from "./user-systemd.ts";


/** Fails when systemd loads `file` from anywhere but the user unit folder office writes. */
export const requireLocalUnit = Effect.fn("systemd.requireLocalUnit")(function* (file: string) {
  const { fragment } = yield* UserSystemd.use(systemd => systemd.state(file));
  const { systemdUser } = yield* machineFolders;

  if (fragment !== "" && fragment !== join(systemdUser, file)) {
    return yield* new OfficeError({ message: `${file} is loaded from ${fragment}; office leaves it alone` });
  }
});

// systemd splits these lines on spaces and expands % specifiers, and ExecStart also $ variables.
export function quoted(text: string): string {
  return `"${text.replaceAll("\\", String.raw`\\`).replaceAll('"', String.raw`\"`).replaceAll("\r", String.raw`\r`).replaceAll("\n", String.raw`\n`).replaceAll("%", "%%")}"`;
}

export function argument(text: string): string {
  // "$$$$" is the replacement pattern for a literal "$$", systemd's escape for "$".
  return quoted(text).replaceAll("$", "$$$$");
}
