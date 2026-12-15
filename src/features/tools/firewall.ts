import { basename } from "node:path";

import { Effect, FileSystem, Result } from "effect";

import { sha256 } from "../../lib/hash.ts";
import { OfficeError } from "../../office.ts";
import type { Office } from "../../office.ts";
import type { Lock } from "../../lock-schema.ts";
import { defaultPins } from "../../versions.ts";
import { readApplied, wantedPins } from "./runtime-pins.ts";
import type { MachineFile } from "../machine/record.ts";
import type { WantedFile, WantedFiles } from "../machine/owned-files.ts";
import { machineFolders } from "../machine/paths.ts";
import { claim, consentCommand } from "../machine/record.ts";
import { downloadSfw, installedSfwPath, sfwDigest } from "./bootstrap.ts";
import { Mise } from "./mise/mise.ts";
import type { Program } from "./mise/mise.ts";
import { hostLayout, hostWrappers, wrapperFiles } from "./sfw.ts";
import { managedSfwPath } from "./tools-root.ts";
import { behindSfw, behindSfwVariable, path as pathVariable } from "../../lib/env.ts";

/** The sfw pin `office up` runs: the one it last applied, else office.lock's, else the tool's default. */
const appliedSfw = Effect.fnUntraced(function* (office: Office) {
  const applied = (yield* readApplied(office))?.pins.sfw;

  if (applied !== undefined) {
    return applied;
  }

  return yield* wantedPins(office).pipe(Effect.map(pins => pins.sfw), Effect.orElseSucceed(() => defaultPins.sfw));
});

/** The SHA-256 of the office's installed sfw, in hex, or undefined when it isn't installed. */
const installedDigest = Effect.fnUntraced(function* () {
  const path = yield* installedSfwPath();

  if (path === undefined) {
    return undefined;
  }
  const fs = yield* FileSystem.FileSystem;

  return sha256(yield* fs.readFile(path));
});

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

/** The office's sfw when Socket Firewall is on and sfw is installed; else undefined. */
export const installedSfw = Effect.fn("firewall.installedSfw")(function* (office: Office) {
  return office.socketFirewall ? yield* installedSfwPath() : undefined;
});

/** The managed executable authorized by the last applied policy; no fallback to desired pins. */
export const verifiedAppliedSfw = Effect.fn("firewall.verifiedAppliedSfw")(function* (office: Office) {
  const path = yield* installedSfw(office);
  if (!path) {
    return yield* new OfficeError({ message: "Managed Socket Firewall is disabled or missing; refusing an unscreened upgrade" });
  }
  const applied = yield* readApplied(office);
  if (!applied || sha256(yield* (yield* FileSystem.FileSystem).readFile(path)) !== sfwDigest(applied.pins.sfw)) {
    return yield* new OfficeError({ message: `${path} does not match an applied Socket Firewall release; run office up` });
  }
  return path;
});

/**
 * How to run a mise install: behind the office's Socket Firewall, refused while it isn't installed;
 * mise itself only with the firewall off in office.ts.
 */
export const miseInstallCommand = Effect.fn("firewall.miseInstallCommand")(function* (office: Office, mise: string) {
  if (!office.socketFirewall) {
    return { argv: [mise] } satisfies Program;
  }
  const sfw = yield* installedSfwPath();

  if (sfw === undefined) {
    return yield* new OfficeError({ message: `Socket Firewall isn't installed at ${managedSfwPath(yield* machineFolders)}, so mise installs nothing unscreened; office install or office up installs it` });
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
    return office.socketFirewall ? "as office no longer writes it" : "as office.ts turns Socket Firewall off";
  }

  return undefined;
});

/**
 * Where the office's sfw stands against the one `office up` applied and the one office.lock pins:
 * true when it is the applied one and nothing is pending, "warn" when office.lock pins another,
 * false when it is missing or not the applied one.
 */
export const sfwState = Effect.fn("firewall.sfwState")(function* (office: Office) {
  const path = managedSfwPath(yield* machineFolders);
  const applied = yield* appliedSfw(office);
  const digest = yield* installedDigest().pipe(Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));

  if (digest === undefined) {
    return { ok: false, detail: `sfw isn't installed at ${path}, so the wrappers refuse to run downloads; office up installs sfw ${applied.version}` } as const;
  }

  if (digest !== sfwDigest(applied)) {
    return { ok: false, detail: `${path} isn't the sfw ${applied.version} office applies; office up installs it` } as const;
  }
  const wanted = yield* Effect.result(wantedPins(office));
  const pending = Result.isFailure(wanted) ? `; ${wanted.failure.message}` : wanted.success.sfw.version !== applied.version ? `; office.lock pins ${wanted.success.sfw.version}, which office up --upgrade installs` : "";

  return { ok: pending === "" ? true : "warn", detail: `sfw ${applied.version} at ${path}, matching office.lock's SHA-256 for this machine${pending}` } as const;
});

/**
 * `office up`'s part on the machine: installs sfw at `pin` in its one place, checked against
 * office.lock's SHA-256 for this machine and its own `--version`. Nothing without consent, or with
 * Socket Firewall off; an installed copy at the same digest stays. Returns one line per change.
 */
export const installSfw = Effect.fn("firewall.installSfw")(function* (office: Office, pin: Lock["sfw"]) {
  if (!office.socketFirewall || (yield* installedDigest()) === sfwDigest(pin)) {
    return [];
  }

  if ((yield* claim(office)).kind !== "ours") {
    return [`office: Socket Firewall ${pin.version} isn't installed: office writes outside its folder only once you agree; run ${consentCommand}, then office sync and office up`];
  }

  return [`office: installed Socket Firewall ${pin.version} in ${yield* downloadSfw(pin)}, checked against office.lock`];
}, Effect.catchTag("PlatformError", (error) => Effect.fail(new OfficeError({ message: error.message }))));