// This machine's folders as the test environment names them now, for a test's own reads and
// assertions: what `machineFolders` reads through Config in the code under test.
import { homedir } from "node:os";
import { foldersOf } from "../../src/features/machine/paths.ts";
import type { MachineFolders } from "../../src/features/machine/paths.ts";

export function hostFolders(): MachineFolders {
  return foldersOf({ ...process.env, HOME: process.env.HOME || homedir() });
}

/** The systemd user unit folder office writes. */
export function unitDir(): string {
  return hostFolders().systemdUser;
}
