import { join, resolve } from "node:path";

import { home, miseHome, miseShims, opencodeBin, xdgHome } from "../machine/paths.ts";

export function profileEnvironment({ omitDefaults = false } = {}): string[] {
  const kinds = ["CONFIG", "DATA", "STATE", "CACHE"] as const;
  const profile = [`HOME=${home()}`];

  for (const [key, folder] of [["XDG", xdgHome], ["MISE", miseHome]] as const) {
    for (const kind of kinds) {
      const value = folder(kind);
      const suffix = key === "XDG" ? "HOME" : "DIR";

      if (!omitDefaults || value !== folder(kind, true)) profile.push(`${key}_${kind}_${suffix}=${value}`);
    }
  }

  return profile;
}

export function bunBin(): string {
  return resolve(process.env.BUN_INSTALL || join(home(), ".bun"), "bin");
}

export function hostBinDirs(): string[] {
  return [join(home(), ".local/bin"), miseShims(), opencodeBin(), bunBin()];
}

export const systemBinDirs = ["/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin"];
