// This machine's folders as the test environment names them now, for a test's own reads and
// assertions: what `machineFolders` reads through Config in the code under test.
import { homedir } from "node:os";
import { join } from "node:path";
import { foldersOf } from "../../src/features/machine/paths.ts";
import type { MachineFolders } from "../../src/features/machine/paths.ts";

export function hostFolders(): MachineFolders {
  return foldersOf({ ...process.env, HOME: process.env.HOME || homedir() });
}

/** The user unit folder the systemd package writes: `$OFFICE_SYSTEMD_USER_DIR`, else `$XDG_CONFIG_HOME/systemd/user`. */
export function unitDir(): string {
  return process.env.OFFICE_SYSTEMD_USER_DIR || join(hostFolders().xdg.CONFIG, "systemd/user");
}
