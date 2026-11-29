import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { Effect } from "effect";

import { OfficeError } from "../../office.ts";
import { runCommand } from "../tools/process.ts";
import { hostFolders } from "../machine/paths.ts";

export { unitDirVariable } from "../machine/paths.ts";

/** The systemd user unit folder, for the host timers a plain caller holds; Effect code reads `machineFolders`' `systemdUser`. */
export function unitDir(): string {
  return hostFolders().systemdUser;
}

export function systemctl(args: string[], { capture = false } = {}): string {
  return execFileSync("systemctl", ["--user", ...args], { encoding: "utf8", stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit" }) ?? "";
}

/** Whether this machine has a systemd user manager; macOS and some WSL setups don't. */
export const hasSystemd = Effect.fn("systemd.hasSystemd")(function* () {
  return (yield* runCommand(["systemctl", "--user", "show", "--property=Version"])).status === 0;
});

export function requireLocalUnit(file: string): void {
  const fragment = systemctl(["show", "--property=FragmentPath", "--value", file], { capture: true }).trim();

  if (fragment !== "" && fragment !== join(unitDir(), file)) throw new OfficeError(`${file} is loaded from ${fragment}; office leaves it alone`);
}

// systemd splits these lines on spaces and expands % specifiers, and ExecStart also $ variables.
export function quoted(text: string): string {
  return `"${text.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\r", "\\r").replaceAll("\n", "\\n").replaceAll("%", "%%")}"`;
}

export function argument(text: string): string {
  // "$$$$" is the replacement pattern for a literal "$$", systemd's escape for "$".
  return quoted(text).replaceAll("$", "$$$$");
}
