import { join } from "node:path";

import type { MachineFolders } from "../machine/paths.ts";

/** Where office keeps the programs it installs for itself, mise, Socket Firewall and the stable gh link. */
export function hostToolsRoot(folders: Pick<MachineFolders, "xdg">): string {
  return join(folders.xdg.DATA, "office/host-tools");
}

/** The office's private mise. */
export function managedMisePath(folders: Pick<MachineFolders, "xdg">): string {
  return join(hostToolsRoot(folders), "bin/mise");
}

/**
 * The office's Socket Firewall, the one place it is installed: the launcher and office up download it
 * here, checked against office.lock, and the launcher, mise installs and the wrappers run it.
 */
export function managedSfwPath(folders: Pick<MachineFolders, "xdg">): string {
  return join(hostToolsRoot(folders), "bin/sfw");
}
