// This machine as a package's functions see it (`HostMachine` in the SDK): whether the owner agreed
// to this office managing it, the digest of the verified host environment a host service loads at
// launch, and the PATH and variables a process started outside a login shell needs. The one place
// that turns the machine record, the PATH policy and the firewall into those facts.
import { dirname, join, resolve } from "node:path";

import { Effect } from "effect";

import { PackageError } from "../../../sdk/index.ts";
import type { HostMachine, PackageServices } from "../../../sdk/index.ts";
import { appConfigDirVariable, appPanelsDirVariable, miseConfigOverride, miseConfigVariable, passedOn, tmpdir } from "../../lib/env.ts";
import { sha256 } from "../../lib/hash.ts";
import type { Office } from "../../office.ts";
import { officeCommand } from "../../tool.ts";
import { projectionPath } from "../tools/applied.ts";
import { hostWrappers } from "../tools/sfw.ts";
import { machineFolders, miseDefault, xdgDefault } from "./paths.ts";
import type { FolderKind, MachineFolders } from "./paths.ts";
import { claim, serviceEnvironment } from "./record.ts";

const kinds: ReadonlyArray<FolderKind> = ["CONFIG", "DATA", "STATE", "CACHE"];

/** HOME and the XDG and mise folders as variables, leaving out those at their defaults with `omitDefaults`. */
export function profileEnvironment(folders: MachineFolders, { omitDefaults = false } = {}): Array<string> {
  const profile = [`HOME=${folders.home}`];

  for (const kind of kinds) {
    if (!omitDefaults || folders.xdg[kind] !== xdgDefault(folders, kind)) {
      profile.push(`XDG_${kind}_HOME=${folders.xdg[kind]}`);
    }
  }

  for (const kind of kinds) {
    if (!omitDefaults || folders.mise[kind] !== miseDefault(folders, kind)) {
      profile.push(`MISE_${kind}_DIR=${folders.mise[kind]}`);
    }
  }

  return profile;
}

export function hostBinDirs(folders: MachineFolders): Array<string> {
  return [join(folders.home, ".local/bin"), folders.miseShims, folders.bunBin];
}

export const systemBinDirs = ["/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin"];

/**
 * The PATH folders and the other variables an unattended run needs: the applied tools, mise's
 * shims, the folders packages put on the recorded host environment's PATH, office's own folder and
 * the system's, behind Socket Firewall's wrappers when it is on; and the home, XDG and mise folders,
 * the machine record and the variables a test or app passes on. Needs no consent.
 */
export const unattendedEnvironment = Effect.fn("hostMachine.unattendedEnvironment")(function* (office: Office) {
  const folders = yield* machineFolders;
  const current = yield* claim(office);
  const recorded = current.kind === "ours" ? current.record.files.find(file => file.path === folders.envFile) : undefined;
  const packageDirs = recorded?.kind === "file" ? recorded.contributions?.flatMap(item => item.path) ?? [] : [];
  const [local, shims, bun] = hostBinDirs(folders);
  const dirs = [projectionPath(office), shims, ...packageDirs, dirname(officeCommand()), local, bun, ...systemBinDirs];

  if (office.socketFirewall) {
    dirs.unshift(hostWrappers(folders));
  }

  const environment = [
    ...profileEnvironment(folders),
    `TMPDIR=${resolve((yield* tmpdir) || "/tmp")}`,
    `OFFICE_MACHINE_DIR=${resolve(folders.machineDir)}`,
    `OFFICE_MACHINE_RECORD=${resolve(folders.machineRecord)}`,
    `${miseConfigVariable}=${resolve((yield* miseConfigOverride) || folders.mise.CONFIG)}`,
  ];

  for (const [key, value] of Object.entries(yield* passedOn([appConfigDirVariable, appPanelsDirVariable]))) {
    environment.push(`${key}=${value}`);
  }

  return { path: [...new Set(dirs)], environment };
});

/** The SHA-256 of the verified host environment a host service of this office loads; "" when it has none. */
export const environmentDigest = Effect.fn("hostMachine.environmentDigest")(function* (office: Office) {
  const text = yield* serviceEnvironment(office);

  return text === "" ? "" : sha256(text);
});

/**
 * The machine facts a package's function gets, read now for `consented`. Each method runs with the
 * services and environment of the caller that built it, and fails with the package's error.
 */
export const hostMachine = Effect.fn("hostMachine.hostMachine")(function* (office: Office) {
  const services = yield* Effect.context<PackageServices>();
  const consented = (yield* claim(office)).kind === "ours";
  const own = <A, E extends { readonly message: string }>(effect: Effect.Effect<A, E, PackageServices>) => effect.pipe(Effect.mapError(error => new PackageError({ message: error.message })), Effect.provide(services));

  return {
    consented,
    environmentDigest: () => own(environmentDigest(office)),
    unattended: () => own(unattendedEnvironment(office)),
  } satisfies HostMachine;
});
