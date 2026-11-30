import { join } from "node:path";
import { Effect } from "effect";

import { OfficeError } from "../../office.ts";
import { runCommand } from "../tools/process.ts";
import { machineFolders } from "../machine/paths.ts";

export { unitDirVariable } from "../machine/paths.ts";

/** `systemctl --user` with `args`, its standard output kept; a failure carries systemctl's own message. */
export const systemctl = Effect.fn("systemd.systemctl")(function* (args: readonly string[]) {
  const result = yield* runCommand(["systemctl", "--user", ...args]);

  if (result.status !== 0) return yield* new OfficeError({ message: `systemctl --user ${args.join(" ")} failed: ${result.stderr.trim() || "see systemd's user journal"}` });

  return result.stdout;
});

/** Whether this machine has a systemd user manager; macOS and some WSL setups don't. */
export const hasSystemd = Effect.fn("systemd.hasSystemd")(function* () {
  return (yield* runCommand(["systemctl", "--user", "show", "--property=Version"])).status === 0;
});

/** Fails when systemd loads `file` from anywhere but the user unit folder office writes. */
export const requireLocalUnit = Effect.fn("systemd.requireLocalUnit")(function* (file: string) {
  const fragment = (yield* systemctl(["show", "--property=FragmentPath", "--value", file])).trim();
  const { systemdUser } = yield* machineFolders;

  if (fragment !== "" && fragment !== join(systemdUser, file)) return yield* new OfficeError({ message: `${file} is loaded from ${fragment}; office leaves it alone` });
});

// systemd splits these lines on spaces and expands % specifiers, and ExecStart also $ variables.
export function quoted(text: string): string {
  return `"${text.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\r", "\\r").replaceAll("\n", "\\n").replaceAll("%", "%%")}"`;
}

export function argument(text: string): string {
  // "$$$$" is the replacement pattern for a literal "$$", systemd's escape for "$".
  return quoted(text).replaceAll("$", "$$$$");
}
