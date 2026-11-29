import { join } from "node:path";

import { type FolderKind, type MachineFolders, miseDefault, xdgDefault } from "../machine/paths.ts";

const kinds: readonly FolderKind[] = ["CONFIG", "DATA", "STATE", "CACHE"];

/** HOME and the XDG and mise folders as variables, leaving out those at their defaults with `omitDefaults`. */
export function profileEnvironment(folders: MachineFolders, { omitDefaults = false } = {}): string[] {
  const profile = [`HOME=${folders.home}`];

  for (const kind of kinds) {
    if (!omitDefaults || folders.xdg[kind] !== xdgDefault(folders, kind)) profile.push(`XDG_${kind}_HOME=${folders.xdg[kind]}`);
  }

  for (const kind of kinds) {
    if (!omitDefaults || folders.mise[kind] !== miseDefault(folders, kind)) profile.push(`MISE_${kind}_DIR=${folders.mise[kind]}`);
  }

  return profile;
}

export function hostBinDirs(folders: MachineFolders): string[] {
  return [join(folders.home, ".local/bin"), folders.miseShims, folders.opencodeBin, folders.bunBin];
}

export const systemBinDirs = ["/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin"];
