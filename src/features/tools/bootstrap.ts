// The tools the launcher installs an office with. Office fetches two itself, each checked against
// office.lock's SHA-256 (the launcher's own pins before the office has one): mise, and Socket
// Firewall, which screens every download after it. mise then fetches pnpm behind Socket Firewall,
// at the exact version the office's machine file names (src/machine-file.ts), into mise's own
// install folder, which no config selects.
import { dirname, isAbsolute, join } from "node:path";
import { Effect, FileSystem } from "effect";

import { behindSfwVariable, path as pathVariable } from "../../lib/env.ts";
import { entryVersion, exactVersion, machineFile, readMachineFile, releaseParts } from "../../machine-file.ts";
import { OfficeError } from "../../office-error.ts";
import type { Lock } from "../../lock-schema.ts";
import { outside } from "../../project/policy.ts";
import { onTerminal } from "../../report/index.ts";
import { defaultPins, readLock } from "../../versions.ts";
import { machineFolders } from "../machine/paths.ts";
import { downloadFile } from "./download.ts";
import { installMise } from "./mise-bootstrap.ts";
import { firstError, Mise } from "./mise/mise.ts";
import type { Program } from "./mise/mise.ts";
import { lockedDigest, miseRelease } from "./mise/pinned.ts";
import { runCommand } from "./process.ts";
import { platformAsset } from "./releases.ts";
import { hostPlatform } from "./runtime-pins.ts";
import { managedMisePath, managedSfwPath } from "./tools-root.ts";

/** `program` run behind Socket Firewall at `sfw`, marked as behind it so a nested package manager doesn't start a second. */
export function throughSfw(sfw: string, program: Program): Program {
  return { argv: [sfw, ...program.argv], env: { ...program.env, [behindSfwVariable]: "1" } };
}

/** The SHA-256 of a pin's release file for this machine, in hex, or undefined where office installs no sfw. */
export function sfwDigest(pin: Lock["sfw"]): string | undefined {
  const platform = hostPlatform();

  return platform === undefined ? undefined : pin.platforms?.[platform]?.replace(/^sha256:/, "");
}

/** The office's sfw when it is installed: an executable file at its one place (managedSfwPath). */
export const installedSfwPath = Effect.fn("bootstrap.installedSfwPath")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = managedSfwPath(yield* machineFolders);
  const info = yield* fs.stat(path).pipe(Effect.orElseSucceed(() => undefined));

  return info?.type === "File" && (info.mode & 0o111) !== 0 ? path : undefined;
});

/**
 * Downloads sfw at `pin` to its one place, checked against the pin's SHA-256 for this machine and
 * its own `--version` before it replaces anything (`downloadFile`). Returns where it is.
 */
export const downloadSfw = Effect.fn("bootstrap.downloadSfw")(function* (pin: Lock["sfw"]) {
  const platform = hostPlatform();
  const digest = sfwDigest(pin);
  const url = platform === undefined ? undefined : platformAsset("sfw", pin.version, platform);

  if (platform === undefined || digest === undefined || url === undefined) {
    return yield* new OfficeError({ message: `office installs Socket Firewall on Linux and macOS, x64 and arm64, not ${process.platform}-${process.arch}` });
  }
  const path = managedSfwPath(yield* machineFolders);

  yield* downloadFile(url, path, {
    what: `sfw ${pin.version}`,
    mode: 0o755,
    sha256: { expected: digest, mismatch: () => new OfficeError({ message: `sfw ${pin.version} for ${platform} doesn't match the SHA-256 the office pins for it; nothing was installed` }) },
    check: (staged) => Effect.gen(function* () {
      const reported = yield* runCommand([staged, "--version"], { timeout: 30_000 });

      if (reported.status !== 0 || !reported.stdout.includes(`version ${pin.version}`)) {
        return yield* new OfficeError({ message: `the downloaded sfw doesn't report version ${pin.version}; nothing was installed` });
      }
    }),
  });

  return path;
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));

/** The path of `command` in mise's install of `tool` at `version`, installed through `program` first when it is missing. */
const miseTool = Effect.fnUntraced(function* (program: Program, mise: string, tool: string, version: string, command: string) {
  const service = yield* Mise;
  const found = yield* service.installedExecutable(mise, tool, version, command);

  if (found !== undefined) {
    return found;
  }
  yield* service.installHost(program, [`${tool}@${version}`]).pipe(
    Effect.mapError(failure => new OfficeError({ message: `mise didn't install ${tool} ${version}: ${firstError(failure)}` })),
  );
  const installed = yield* service.installedExecutable(mise, tool, version, command);

  if (installed === undefined) {
    return yield* new OfficeError({ message: `mise installed ${tool} ${version}, but it has no ${command}` });
  }

  return installed;
});

/** A yes to `message` from the terminal; no for anything else, Esc or Ctrl+C included. */
const askYes = (message: string) => Effect.gen(function* () {
  const { Prompt } = yield* Effect.promise(() => import("effect/cli"));

  return yield* Prompt.Confirm({ message, initial: false }).pipe(Effect.catchTag("QuitError", () => Effect.succeed(false)));
});

/**
 * The mise and Socket Firewall the launcher installs with: the mise on this machine and the office's
 * sfw, else verified ones at office.lock's pins (the launcher's own before `office pin`) in
 * host-tools, fetched with `--install-deps` or a yes, mise first.
 */
const launcherRoots = Effect.fnUntraced(function* (root: string, installDeps: boolean) {
  const fs = yield* FileSystem.FileSystem;

  // Finding mise runs the candidates, so a mise in the project, or under a node_modules, on PATH stops it first.
  for (const dir of (yield* pathVariable).split(":").filter(entry => isAbsolute(entry))) {
    const file = join(dir, "mise");

    if ((yield* fs.exists(file)) && (!outside(root, file) || !outside(root, yield* fs.realPath(file)))) {
      return yield* new OfficeError({ message: `Refusing project-local mise: ${file}` });
    }
  }
  const foundMise = yield* (yield* Mise).executable;
  const foundSfw = yield* installedSfwPath();

  if (foundMise !== undefined && foundSfw !== undefined) {
    return { mise: foundMise, sfw: foundSfw };
  }
  const lock = yield* readLock(root);
  const pins = { mise: lock?.mise ?? defaultPins.mise, sfw: lock?.sfw ?? defaultPins.sfw };
  const folders = yield* machineFolders;
  const missing = [...(foundMise === undefined ? [`mise ${pins.mise.version}`] : []), ...(foundSfw === undefined ? [`Socket Firewall ${pins.sfw.version}`] : [])].join(" and ");
  const where = dirname(managedMisePath(folders));
  const question = `Office installs the office's tools with mise, behind Socket Firewall. Install verified ${missing} in ${where}? No mise config, global selection or shell profile changes.`;
  const allowed = installDeps || ((yield* onTerminal) && (yield* askYes(question)));

  if (!allowed) {
    const subject = foundMise === undefined && foundSfw === undefined ? "mise and Socket Firewall aren't" : foundMise === undefined ? "mise isn't" : "Socket Firewall isn't";

    return yield* new OfficeError({ message: `${subject} installed; rerun with --install-deps to install verified ${missing} in ${where}` });
  }
  if (foundMise === undefined) {
    yield* installMise(yield* miseRelease(pins.mise.version), lockedDigest(pins.mise));
  }

  return { mise: foundMise ?? managedMisePath(folders), sfw: foundSfw ?? (yield* downloadSfw(pins.sfw)) };
});

/**
 * The exact version the machine file's pnpm line gives, or a failure naming the line to add: the
 * launcher installs only one exact release, like an owner's hold of a shared tool.
 */
function pnpmVersion(tools: Readonly<Record<string, unknown>> | undefined) {
  const entry = tools?.pnpm;
  const version = entryVersion(entry);
  const why = entry === undefined ? "has no pnpm line" : `gives pnpm ${JSON.stringify(entry)}, not one exact version`;

  return version !== undefined && exactVersion.test(version) && releaseParts(version) >= 3
    ? Effect.succeed(version)
    : Effect.fail(new OfficeError({ message: `${machineFile} ${why}, which the launcher installs the office with; add pnpm = "<version>" under [tools] in ${machineFile}` }));
}

/**
 * The pnpm the launcher runs and the Socket Firewall it runs pnpm behind: mise and sfw first,
 * fetched by office if missing, then mise's install of the exact pnpm the machine file of the
 * office at `root` names, fetched behind sfw.
 */
export const bootstrapTools = Effect.fn("bootstrap.tools")(function* (root: string, installDeps: boolean) {
  const tools = (yield* readMachineFile(root).pipe(Effect.mapError(error => new OfficeError({ message: `${machineFile} can't be read: ${error.message}` }))))?.tools;
  const pnpm = yield* pnpmVersion(tools);
  const { mise, sfw } = yield* launcherRoots(root, installDeps);
  const fs = yield* FileSystem.FileSystem;

  // Nor the mise found, wherever it came from.
  if (!outside(root, mise) || !outside(root, yield* fs.realPath(mise))) {
    return yield* new OfficeError({ message: `Refusing project-local mise: ${mise}` });
  }

  return { sfw, pnpm: yield* miseTool(throughSfw(sfw, { argv: [mise] }), mise, "pnpm", pnpm, "pnpm") };
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));