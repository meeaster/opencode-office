import { existsSync, readdirSync, rmdirSync } from "node:fs";
import { basename, dirname } from "node:path";

import { Effect, FileSystem } from "effect";

import { type Change, isFailure } from "../../lib/change.ts";
import { sha256 } from "../../lib/hash.ts";
import { plain } from "../../lib/plain.ts";
import { type Office, OfficeError } from "../../office.ts";
import type { Lock } from "../../lock-schema.ts";
import { defaultPins } from "../../versions.ts";
import { hostPlatform, readApplied, wantedPins } from "./runtime-pins.ts";
import { fileState, type MachineLine, occupied, type WantedFile, type WantedFiles } from "../machine/owned-files.ts";
import { machineRecordPath } from "../machine/paths.ts";
import { claim, consentCommand, type MachineFile, replaceReceipt } from "../machine/record.ts";
import { miseExecutable } from "./mise-bootstrap.ts";
import { platformAsset } from "./releases.ts";
import { behindSfwVariable, hostLayout, hostWrappers, wrapperFiles } from "./sfw.ts";
import { downloadTo, fileSha256 } from "./download.ts";
import { runCommand } from "./process.ts";

/** The sfw pin `office up` runs: the one it last applied, else office.yaml's, else the tool's default. */
function appliedSfw(office: Office): Lock["sfw"] {
  const applied = readApplied(office)?.pins.sfw;

  if (applied !== undefined) return applied;

  try {
    return wantedPins(office).sfw;
  } catch {
    return defaultPins.sfw;
  }
}

/** The SHA-256 of a pin's release file for this machine, in hex, or undefined where office installs no sfw. */
function sfwDigest(pin: Lock["sfw"]): string | undefined {
  const platform = hostPlatform();

  return platform === undefined ? undefined : pin.platforms?.[platform]?.replace(/^sha256:/, "");
}

export function wantedFirewall(office: Office): WantedFiles {
  const wanted: WantedFile[] = [];
  const problems: string[] = [];

  if (!office.socketFirewall) return { wanted, problems };

  const mise = miseExecutable();
  const files = wrapperFiles(hostLayout(mise ?? ""));
  const digest = sfwDigest(appliedSfw(office));

  wanted.push({ file: { kind: "file", path: files.script.path, package: null, sha256: sha256(files.script.text) }, what: "the Socket Firewall wrapper script", made: "", text: files.script.text });

  for (const link of files.links) wanted.push({ file: { kind: "link", path: link.path, package: null, target: link.target }, what: `the Socket Firewall wrapper for ${basename(link.path)}`, made: "" });

  if (mise !== undefined) wanted.push({ file: { kind: "file", path: files.mise.path, package: null, sha256: sha256(files.mise.text) }, what: `the mise wrapper, which runs ${mise}'s installs through Socket Firewall`, made: "", text: files.mise.text });
  else problems.push(`no mise program found on PATH or in office's host-tools, so ${files.mise.path} isn't written and mise installs don't go through Socket Firewall; install mise (office setup --install-deps) and run office sync`);

  if (digest !== undefined) wanted.push({ file: { kind: "file", path: hostLayout("").sfw, package: null, sha256: digest }, what: "Socket Firewall", made: "", text: undefined });

  return { wanted, problems };
}

type InstallCommand = { command: string; prefix: string[]; env: NodeJS.ProcessEnv };

/** How to run a mise install: behind the office's Socket Firewall when office installed it, else mise itself. */
export const miseInstallCommand = Effect.fn("firewall.miseInstallCommand")(function* (office: Office, mise: string, env: NodeJS.ProcessEnv = process.env) {
  const direct: InstallCommand = { command: mise, prefix: [], env };

  if (!office.socketFirewall) return direct;
  const current = yield* plain(() => claim(office));
  const sfw = hostLayout("").sfw;
  const installed = current.kind === "ours" ? current.record.files.find(file => file.path === sfw) : undefined;
  const state = installed === undefined ? "missing" : yield* plain(() => fileState(installed));

  if (state === "missing") return direct;

  if (state !== "present") return yield* new OfficeError({ message: `Socket Firewall at ${sfw} changed since office installed it; restore it before running mise installs` });
  const path = env.PATH?.split(":").filter(dir => dir !== hostWrappers()).join(":");
  const screened = { ...env, PATH: path, [behindSfwVariable]: "1" };

  const screenedCommand: InstallCommand = env[behindSfwVariable] === "1" ? { command: mise, prefix: [], env: screened } : { command: sfw, prefix: [mise], env: screened };

  return screenedCommand;
});

/** Whether a wanted file is sfw, which `office up` installs rather than sync. */
function isSfw(file: MachineFile): boolean {
  return file.path === hostLayout("").sfw;
}

/** Removes the sfw folders when removing their files left them empty. */
export function removeEmptyFirewallFolders(): void {
  for (const folder of [hostWrappers(), hostLayout("").root]) {
    if (existsSync(folder) && readdirSync(folder).length === 0) rmdirSync(folder);
  }
}

export function firewallRemovalReason(office: Office, file: MachineFile): string | undefined {
  if (file.path.startsWith(`${hostLayout("").root}/`)) return office.socketFirewall ? "as office no longer writes it" : "as office.yaml turns Socket Firewall off";
}

export function firstFirewallInstallNotice(office: Office, lines: readonly Change[], files: readonly MachineFile[]): string | undefined {
  if (office.socketFirewall && lines.some((line) => !isFailure(line) && line.startsWith(`wrote ${hostLayout("").script}`)) && !files.some(isSfw)) {
    return `Socket Firewall itself isn't installed yet, so the wrappers refuse to run downloads: office up installs sfw ${appliedSfw(office).version}`;
  }
}

export function missingSfw(office: Office, file: MachineFile): string | undefined {
  if (isSfw(file)) return `not installed; office up installs sfw ${appliedSfw(office).version}, and until then the wrappers refuse to run downloads`;
}

/** sfw's line: the version installed against the one office up applied and the one office.yaml pins. */
export function sfwLine(office: Office, file: MachineFile, mode: "record-only" | "wanted"): MachineLine | undefined {
  if (!isSfw(file) || (mode === "record-only" && !office.socketFirewall)) return undefined;

  const state = fileState(file);
  const name = `machine ${file.path}`;
  const applied = appliedSfw(office);
  const installed = file.kind === "file" && file.sha256 === sfwDigest(applied) ? applied.version : undefined;

  if (state === "changed") return { ok: false, name, detail: "changed since office installed it; office leaves it: delete it, then office up" };

  if (state !== "present") return { ok: false, name, detail: `missing, so the wrappers refuse to run downloads; office up installs sfw ${applied.version}` };

  if (installed === undefined) return { ok: false, name, detail: `Socket Firewall, but not the sfw ${applied.version} office applies; office up installs it` };

  let pending = "";

  try {
    const wanted = wantedPins(office).sfw.version;

    if (wanted !== applied.version) pending = `; office.yaml pins ${wanted}, which office up --upgrade installs`;
  } catch (error) {
    pending = `; ${error instanceof Error ? error.message : String(error)}`;
  }

  return { ok: pending === "" ? true : "warn", name, detail: `Socket Firewall ${installed}, matching office.lock's SHA-256 for this machine${pending}` };
}

/**
 * `office up`'s part on the machine: installs sfw at `pin`, checked against office.lock's
 * SHA-256 for this machine and its own `--version`, and records it. Nothing without consent, or with
 * Socket Firewall off; an installed copy at the same digest stays. Returns one line per change.
 */
export const installSfw = Effect.fn("firewall.installSfw")(function* (office: Office, pin: Lock["sfw"]) {
  if (!office.socketFirewall) return [];

  const current = yield* plain(() => claim(office));

  if (current.kind !== "ours") return [`office: Socket Firewall isn't installed: office writes outside its folder only once you agree; run ${consentCommand}, then office sync and office up`];

  const platform = hostPlatform();
  const digest = sfwDigest(pin);
  const url = platform === undefined ? undefined : platformAsset("sfw", pin.version, platform);

  if (platform === undefined || digest === undefined || url === undefined) return yield* new OfficeError({ message: `office installs Socket Firewall on Linux and macOS, x64 and arm64, not ${process.platform}-${process.arch}; give sfw enabled: false under tools in office.yaml` });

  const path = hostLayout("").sfw;
  const record = current.record;
  const recorded = record.files.find((file) => file.path === path);
  const state = recorded === undefined ? undefined : yield* plain(() => fileState(recorded));

  if (recorded !== undefined && state === "present" && recorded.kind === "file" && recorded.sha256 === digest) return [];

  if (recorded === undefined ? yield* plain(() => occupied(path)) : state === "changed") return yield* new OfficeError({ message: `${path} ${recorded === undefined ? `exists and ${machineRecordPath()} doesn't list it` : "changed since office installed it"}, so office leaves it; move it away and run office up` });

  const fs = yield* FileSystem.FileSystem;
  // Written beside the final file and renamed, so the wrappers never run half a download.
  const staging = `${path}.new`;

  yield* fs.makeDirectory(dirname(path), { recursive: true });

  yield* Effect.gen(function* () {
    yield* downloadTo(url, `sfw ${pin.version}`, staging, { flag: "w", mode: 0o755 });

    if ((yield* fileSha256(staging)) !== digest) return yield* new OfficeError({ message: `sfw ${pin.version} for ${platform} doesn't match office.lock's SHA-256; nothing was installed` });

    const reported = yield* runCommand([staging, "--version"], { timeout: 30_000 });

    if (reported.status !== 0 || !reported.stdout.includes(`version ${pin.version}`)) return yield* new OfficeError({ message: `the downloaded sfw doesn't report version ${pin.version}; nothing was installed` });

    yield* fs.rename(staging, path);
  }).pipe(Effect.ensuring(fs.remove(staging, { force: true }).pipe(Effect.ignore)));

  const file: MachineFile = { kind: "file", path, package: null, sha256: digest };

  yield* plain(() => replaceReceipt(record, file));

  return [`office: installed Socket Firewall ${pin.version} in ${path}, checked against office.lock`];
}, Effect.catchTag("PlatformError", (error) => Effect.fail(new OfficeError({ message: error.message }))));
