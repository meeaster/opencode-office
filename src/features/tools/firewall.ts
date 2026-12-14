import { basename } from "node:path";

import { Effect, FileSystem } from "effect";

import { sha256 } from "../../lib/hash.ts";
import { entryVersion, machineFile, readMachineFile, sfwCommand, sfwTool } from "../../machine-file.ts";
import { OfficeError } from "../../office.ts";
import type { Office } from "../../office.ts";
import type { MachineFile } from "../machine/record.ts";
import type { WantedFile, WantedFiles } from "../machine/owned-files.ts";
import { machineFolders } from "../machine/paths.ts";
import { claim, consentCommand } from "../machine/record.ts";
import { installSfw as installSfwTool } from "./bootstrap.ts";
import { Mise } from "./mise/mise.ts";
import type { Program } from "./mise/mise.ts";
import { hostLayout, hostWrappers, wrapperFiles } from "./sfw.ts";
import { sfwLink } from "./tools-root.ts";
import { behindSfw, behindSfwVariable, path as pathVariable } from "../../lib/env.ts";

export const wantedFirewall = Effect.fn("firewall.wantedFirewall")(function* (office: Office) {
  const wanted: Array<WantedFile> = [];
  const problems: Array<string> = [];

  if (!office.socketFirewall) {
    return { wanted, problems } satisfies WantedFiles;
  }

  const folders = yield* machineFolders;
  const mise = yield* (yield* Mise).executable;
  const files = wrapperFiles(hostLayout(folders, mise ?? ""));

  wanted.push({ file: { kind: "file", path: files.script.path, package: null, sha256: sha256(files.script.text) }, what: "the Socket Firewall wrapper script", made: "", text: files.script.text });

  for (const link of files.links) {
    wanted.push({ file: { kind: "link", path: link.path, package: null, target: link.target }, what: `the Socket Firewall wrapper for ${basename(link.path)}`, made: "" });
  }

  if (mise !== undefined) {
    wanted.push({ file: { kind: "file", path: files.mise.path, package: null, sha256: sha256(files.mise.text) }, what: `the mise wrapper, which runs ${mise}'s installs through Socket Firewall`, made: "", text: files.mise.text });
  } else {
    problems.push(`no mise program found on PATH or in office's host-tools, so ${files.mise.path} isn't written and mise installs don't go through Socket Firewall; install mise (office setup --install-deps) and run office sync`);
  }

  return { wanted, problems } satisfies WantedFiles;
});

/** The office's sfw, through its stable link, when Socket Firewall is on and the link leads to it; else undefined. */
export const installedSfw = Effect.fn("firewall.installedSfw")(function* (office: Office) {
  if (!office.socketFirewall) {
    return undefined;
  }
  const fs = yield* FileSystem.FileSystem;
  const link = sfwLink(yield* machineFolders);
  const info = yield* fs.stat(link).pipe(Effect.orElseSucceed(() => undefined));

  return info?.type === "File" && (info.mode & 0o111) !== 0 ? link : undefined;
});

/**
 * How to run a mise install: behind mise's install of the Socket Firewall the machine file names,
 * refused while it isn't installed; mise itself only with the firewall off.
 */
export const miseInstallCommand = Effect.fn("firewall.miseInstallCommand")(function* (office: Office, mise: string) {
  const version = yield* sfwVersion(office);

  if (version === undefined) {
    return { argv: [mise] } satisfies Program;
  }
  const sfw = yield* (yield* Mise).installedExecutable(mise, sfwTool, version, sfwCommand);

  if (sfw === undefined) {
    return yield* new OfficeError({ message: `Socket Firewall ${version} from ${machineFile} isn't installed, so mise installs nothing unscreened; office install or office up installs it` });
  }
  const path = yield* pathVariable;
  const wrappers = hostWrappers(yield* machineFolders);
  const behind = { [behindSfwVariable]: "1" };
  const screened = path === "" ? behind : { ...behind, PATH: path.split(":").filter(dir => dir !== wrappers).join(":") };

  return { argv: (yield* behindSfw) ? [mise] : [sfw, mise], env: screened } satisfies Program;
});

/** Removes the sfw folders when removing their files left them empty. */
export const removeEmptyFirewallFolders = Effect.fn("firewall.removeEmptyFirewallFolders")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const folders = yield* machineFolders;

  for (const folder of [hostWrappers(folders), hostLayout(folders, "").root]) {
    const entries = yield* fs.readDirectory(folder).pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)));

    // Empty, as just read: the recursive removal is rmdir's.
    if (entries !== undefined && entries.length === 0) {
      yield* fs.remove(folder, { recursive: true });
    }
  }
}, Effect.catchTag("PlatformError", (error) => Effect.fail(new OfficeError({ message: error.message }))));

export const firewallRemovalReason = Effect.fn("firewall.firewallRemovalReason")(function* (office: Office, file: MachineFile) {
  if (file.path.startsWith(`${hostLayout(yield* machineFolders, "").root}/`)) {
    return office.socketFirewall ? "as office no longer writes it" : `as ${machineFile} turns Socket Firewall off`;
  }

  return undefined;
});

/** The sfw version the machine file names, or undefined when Socket Firewall is off. */
export const sfwVersion = Effect.fn("firewall.sfwVersion")(function* (office: Office) {
  if (!office.socketFirewall) {
    return undefined;
  }
  const version = entryVersion((yield* readMachineFile(office.dir))?.tools[sfwTool]);

  if (version === undefined) {
    return yield* new OfficeError({ message: `${machineFile}'s ${sfwTool} line gives no version; write it as "${sfwTool}" = "<version>" under [tools]` });
  }

  return version;
});

/**
 * `office up`'s part on the machine: has mise install the sfw the machine file names, on its own,
 * and points the wrappers' stable link at it. Nothing without consent, or with Socket Firewall off.
 * Returns one line per change.
 */
export const installSfw = Effect.fn("firewall.installSfw")(function* (office: Office) {
  const version = yield* sfwVersion(office);

  if (version === undefined) {
    return [];
  }

  if ((yield* claim(office)).kind !== "ours") {
    return [`office: Socket Firewall isn't installed: office writes outside its folder only once you agree; run ${consentCommand}, then office sync and office up`];
  }
  const mise = yield* (yield* Mise).executable;

  if (mise === undefined) {
    return yield* new OfficeError({ message: "Socket Firewall isn't installed, as there is no mise to install it; install mise (office setup --install-deps) and run office up" });
  }
  const { link, moved } = yield* installSfwTool(mise, version);

  return moved ? [`office: Socket Firewall ${version}, installed by mise from ${machineFile}, now runs from ${link}`] : [];
});