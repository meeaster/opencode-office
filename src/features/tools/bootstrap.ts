// The tools the launcher installs an office with, from its machine file (src/machine-file.ts):
// mise, the one program office fetches itself; then Socket Firewall, the first thing mise fetches,
// installed on its own since nothing can screen the screener's own download; then pnpm, which mise
// fetches behind it. Each is an exact version of the machine file's, installed into mise's own
// install folder, which no config selects. `office up` installs the same sfw and links it where the
// wrappers run it (installSfw).
import { dirname, isAbsolute, join } from "node:path";
import { Effect, FileSystem } from "effect";

import { behindSfwVariable, path as pathVariable } from "../../lib/env.ts";
import { entryVersion, exactVersion, machineFile, readMachineFile, releaseParts, sfwCommand, sfwTool } from "../../machine-file.ts";
import { OfficeError } from "../../office-error.ts";
import { outside } from "../../project/policy.ts";
import { onTerminal } from "../../report/index.ts";
import { defaultPins, readLock } from "../../versions.ts";
import { machineFolders } from "../machine/paths.ts";
import { installMise } from "./mise-bootstrap.ts";
import { firstError, Mise } from "./mise/mise.ts";
import type { Program } from "./mise/mise.ts";
import { lockedDigest, miseRelease } from "./mise/pinned.ts";
import { managedMisePath, sfwLink } from "./tools-root.ts";

/** Points `link` at `target`, replacing what was there in one rename. */
export const relink = Effect.fnUntraced(function* (link: string, target: string) {
  const fs = yield* FileSystem.FileSystem;
  const temporary = `${link}.${process.pid}.new`;

  yield* fs.makeDirectory(dirname(link), { recursive: true });

  yield* fs.symlink(target, temporary).pipe(
    Effect.andThen(fs.rename(temporary, link)),
    Effect.ensuring(fs.remove(temporary, { force: true }).pipe(Effect.ignore)),
  );
});

/** `program` run behind Socket Firewall at `sfw`, marked as behind it so a nested package manager doesn't start a second. */
export function throughSfw(sfw: string, program: Program): Program {
  return { argv: [sfw, ...program.argv], env: { ...program.env, [behindSfwVariable]: "1" } };
}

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

/**
 * Socket Firewall at `version`, installed by mise on its own, and the stable link the wrappers run
 * pointed at it. Returns the link and whether it moved.
 */
export const installSfw = Effect.fn("bootstrap.installSfw")(function* (mise: string, version: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* miseTool({ argv: [mise] }, mise, sfwTool, version, sfwCommand);
  const link = sfwLink(yield* machineFolders);

  if ((yield* fs.realPath(link).pipe(Effect.orElseSucceed(() => undefined))) === (yield* fs.realPath(path))) {
    return { link, moved: false };
  }
  yield* relink(link, path);

  return { link, moved: true };
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));

/**
 * The mise the launcher installs with: the one on this machine, else verified mise at office.lock's
 * pin (the tested default before `office pin`) in host-tools, with `--install-deps` or a yes.
 */
const launcherMise = Effect.fnUntraced(function* (root: string, installDeps: boolean) {
  const fs = yield* FileSystem.FileSystem;

  // Finding mise runs the candidates, so a mise in the project, or under a node_modules, on PATH stops it first.
  for (const dir of (yield* pathVariable).split(":").filter(entry => isAbsolute(entry))) {
    const file = join(dir, "mise");

    if ((yield* fs.exists(file)) && (!outside(root, file) || !outside(root, yield* fs.realPath(file)))) {
      return yield* new OfficeError({ message: `Refusing project-local mise: ${file}` });
    }
  }
  const service = yield* Mise;
  const found = yield* service.executable;

  if (found !== undefined) {
    return found;
  }
  const pin = (yield* readLock(root))?.mise ?? defaultPins.mise;
  const path = managedMisePath(yield* machineFolders);
  const question = `Office installs the office's tools with mise, which isn't installed. Install verified mise ${pin.version} in ${dirname(path)}? No mise config, global selection or shell profile changes.`;
  const allowed = installDeps || ((yield* onTerminal) && (yield* askYes(question)));

  if (!allowed) {
    return yield* new OfficeError({ message: `mise isn't installed; rerun with --install-deps to install verified mise ${pin.version} in ${dirname(path)}, or install mise on PATH` });
  }
  yield* installMise(yield* miseRelease(pin.version), lockedDigest(pin));

  return path;
});

/** A yes to `message` from the terminal; no for anything else, Esc or Ctrl+C included. */
const askYes = (message: string) => Effect.gen(function* () {
  const { Prompt } = yield* Effect.promise(() => import("effect/cli"));

  return yield* Prompt.Confirm({ message, initial: false }).pipe(Effect.catchTag("QuitError", () => Effect.succeed(false)));
});

/**
 * The exact version a machine file line gives, or a failure naming the line to add: the launcher
 * installs only one exact release of each, like an owner's hold of a shared tool.
 */
function lineVersion(tools: Readonly<Record<string, unknown>> | undefined, key: string, what: string) {
  const entry = tools?.[key];
  const version = entryVersion(entry);
  const line = `${key.includes(":") ? JSON.stringify(key) : key} = "<version>"`;
  const why = entry === undefined ? `has no ${what} line` : `gives ${what} ${JSON.stringify(entry)}, not one exact version`;

  return version !== undefined && exactVersion.test(version) && releaseParts(version) >= 3
    ? Effect.succeed(version)
    : Effect.fail(new OfficeError({ message: `${machineFile} ${why}, which the launcher installs the office with; add ${line} under [tools] in ${machineFile}` }));
}

/**
 * The pnpm the launcher runs and the Socket Firewall it runs pnpm behind, both mise's installs of
 * the exact versions the machine file of the office at `root` names: mise first if missing, then
 * sfw on its own, then pnpm behind it. The launcher runs sfw from mise's install and leaves the
 * machine-wide link the wrappers run to `office up`, which checks this office manages the machine.
 */
export const bootstrapTools = Effect.fn("bootstrap.tools")(function* (root: string, installDeps: boolean) {
  const tools = (yield* readMachineFile(root).pipe(Effect.mapError(error => new OfficeError({ message: `${machineFile} can't be read: ${error.message}` }))))?.tools;
  const pnpm = yield* lineVersion(tools, "pnpm", "pnpm");
  const sfwVersion = yield* lineVersion(tools, sfwTool, "Socket Firewall");
  const mise = yield* launcherMise(root, installDeps);
  const fs = yield* FileSystem.FileSystem;

  // Nor the mise found, wherever it came from.
  if (!outside(root, mise) || !outside(root, yield* fs.realPath(mise))) {
    return yield* new OfficeError({ message: `Refusing project-local mise: ${mise}` });
  }
  const sfw = yield* miseTool({ argv: [mise] }, mise, sfwTool, sfwVersion, sfwCommand);

  return { sfw, pnpm: yield* miseTool(throughSfw(sfw, { argv: [mise] }), mise, "pnpm", pnpm, "pnpm") };
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));
