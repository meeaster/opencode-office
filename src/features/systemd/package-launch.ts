import { dirname, join, resolve } from "node:path";
import type { Office } from "../../office.ts";
import { officeCommand } from "../../tool.ts";
import { home, machineDir, machineRecordPath } from "../machine/paths.ts";
import { hostBinDirs, profileEnvironment } from "./host-profile.ts";
import { argument, quoted } from "./systemd.ts";

/** The unit lines for running a package script with the verified machine environment. */
export function packageLaunch(office: Office, dir: string, script: string): string {
  const command = officeCommand();
  const path = [...new Set([dirname(command), ...hostBinDirs()])].join(":");
  const defaultCodex = join(home(), ".codex");
  const codex = resolve(process.env.CODEX_HOME || defaultCodex);

  const profile = [
    ...profileEnvironment({ omitDefaults: true }),
    `OFFICE_MACHINE_RECORD=${resolve(machineRecordPath())}`,
    `OFFICE_MACHINE_DIR=${resolve(machineDir())}`,
    "MISE_AUTO_INSTALL=0",
    "MISE_NOT_FOUND_AUTO_INSTALL=0",
  ];

  if (codex !== defaultCodex) profile.push(`CODEX_HOME=${codex}`);

  const setup = [
    'export PATH="$1:$PATH"',
    '[[ -x "$2" ]] || { echo "Office launcher missing: $2; restore it or run office up --upgrade from its new location" >&2; exit 127; }',
    'env_script=$("$2" --office "$3" env host-service "$4") || { echo "Cannot load host service environment; check the machine record and run office up --upgrade with a compatible launcher" >&2; exit 1; }',
    'source /dev/stdin <<< "$env_script"',
    'export MISE_AUTO_INSTALL=0 MISE_NOT_FOUND_AUTO_INSTALL=0',
    'cd -- "$5"',
    'exec /bin/bash "$6"',
  ].join("; ");

  const args = ["/bin/bash", "-ec", setup, "office", path, command, office.dir, office.name, dir, script];

  return [...profile.map(value => `Environment=${quoted(value)}`), `ExecStart=${args.map(argument).join(" ")}`].join("\n");
}
