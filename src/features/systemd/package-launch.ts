import { dirname, join, resolve } from "node:path";

import { Config, Effect } from "effect";

import type { Office } from "../../office.ts";
import { plain } from "../../lib/plain.ts";
import { officeCommand } from "../../tool.ts";
import { home, machineDir, machineRecordPath } from "../machine/paths.ts";
import { hostBinDirs, profileEnvironment } from "./host-profile.ts";
import { argument, quoted } from "./systemd.ts";

/** What a package script's launch lines take from this machine: the launcher, its PATH and the verified environment. */
export type LaunchProfile = { readonly command: string; readonly path: string; readonly profile: readonly string[] };

/** This machine's launch profile, read once before a unit renders, so rendering reads nothing. */
export const launchProfile = Effect.fn("packageLaunch.launchProfile")(function* () {
  const { command, binDirs, homeDir, profile, record, machine } = yield* plain(() => ({
    command: officeCommand(), binDirs: hostBinDirs(), homeDir: home(), profile: profileEnvironment({ omitDefaults: true }), record: machineRecordPath(), machine: machineDir(),
  }));

  const defaultCodex = join(homeDir, ".codex");
  const codex = resolve((yield* Config.String("CODEX_HOME").pipe(Config.withDefault(""), Effect.orDie)) || defaultCodex);

  const environment = [
    ...profile,
    `OFFICE_MACHINE_RECORD=${resolve(record)}`,
    `OFFICE_MACHINE_DIR=${resolve(machine)}`,
    "MISE_AUTO_INSTALL=0",
    "MISE_NOT_FOUND_AUTO_INSTALL=0",
  ];

  if (codex !== defaultCodex) environment.push(`CODEX_HOME=${codex}`);

  return { command, path: [...new Set([dirname(command), ...binDirs])].join(":"), profile: environment } satisfies LaunchProfile;
});

/** The unit lines for running a package script with the verified machine environment. */
export function packageLaunch(launch: LaunchProfile, office: Pick<Office, "dir" | "name">, dir: string, script: string): string {
  const setup = [
    'export PATH="$1:$PATH"',
    '[[ -x "$2" ]] || { echo "Office launcher missing: $2; restore it or run office up --upgrade from its new location" >&2; exit 127; }',
    'env_script=$("$2" --office "$3" env host-service "$4") || { echo "Cannot load host service environment; check the machine record and run office up --upgrade with a compatible launcher" >&2; exit 1; }',
    'source /dev/stdin <<< "$env_script"',
    'export MISE_AUTO_INSTALL=0 MISE_NOT_FOUND_AUTO_INSTALL=0',
    'cd -- "$5"',
    'exec /bin/bash "$6"',
  ].join("; ");

  const args = ["/bin/bash", "-ec", setup, "office", launch.path, launch.command, office.dir, office.name, dir, script];

  return [...launch.profile.map(value => `Environment=${quoted(value)}`), `ExecStart=${args.map(argument).join(" ")}`].join("\n");
}
