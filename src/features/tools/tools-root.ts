import { join } from "node:path";

import type { MachineFolders } from "../machine/paths.ts";

/** Where office keeps the programs it installs for itself, mise and the stable gh and sfw links. */
export function hostToolsRoot(folders: Pick<MachineFolders, "xdg">): string {
  return join(folders.xdg.DATA, "office/host-tools");
}

/** The office's private mise. */
export function managedMisePath(folders: Pick<MachineFolders, "xdg">): string {
  return join(hostToolsRoot(folders), "bin/mise");
}

/** The stable path the Socket Firewall wrappers run: a link to mise's install of the machine file's sfw. */
export function sfwLink(folders: Pick<MachineFolders, "xdg">): string {
  return join(hostToolsRoot(folders), "bin/sfw");
}
