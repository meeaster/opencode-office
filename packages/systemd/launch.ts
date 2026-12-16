// The lines that run a package script as a unit's process: the office launcher loads the verified
// host environment at start, so a unit never holds the environment itself.
import { dirname, join, resolve } from "node:path";

import { Config, Effect } from "effect";
import type { HostMachine, OfficeInfo } from "@office/core/sdk";
import { argument, quoted } from "./unit-files.ts";

/** What a package script's launch lines take from this machine: the launcher, its PATH and the profile variables. */
export type LaunchProfile = { readonly command: string; readonly path: string; readonly profile: ReadonlyArray<string> };

const kinds = ["CONFIG", "DATA", "STATE", "CACHE"] as const;

const xdgDefaults = { CONFIG: ".config", DATA: ".local/share", STATE: ".local/state", CACHE: ".cache" };

const optional = (name: string) => Effect.gen(function* () {
  return yield* Config.String(name).pipe(Config.withDefault(""));
}).pipe(Effect.orDie);

/**
 * This machine's launch profile, read once before a unit renders, so rendering reads nothing: HOME,
 * the XDG and mise folders not at their defaults and the machine record from the office's
 * unattended environment, with mise's automatic installs off and a CODEX_HOME away from its default.
 */
export const launchProfile = Effect.fn("systemd.launchProfile")(function* (office: OfficeInfo, machine: HostMachine) {
  const { environment } = yield* machine.unattended();
  const value = (name: string) => environment.find(line => line.startsWith(`${name}=`))?.slice(name.length + 1) ?? "";
  const home = value("HOME");
  const xdg = (kind: typeof kinds[number]) => value(`XDG_${kind}_HOME`);
  const mise = (kind: typeof kinds[number]) => value(`MISE_${kind}_DIR`);
  const profile = [`HOME=${home}`];

  for (const kind of kinds) {
    if (xdg(kind) !== join(home, xdgDefaults[kind])) {
      profile.push(`XDG_${kind}_HOME=${xdg(kind)}`);
    }
  }

  for (const kind of kinds) {
    if (mise(kind) !== resolve(join(xdg(kind), "mise"))) {
      profile.push(`MISE_${kind}_DIR=${mise(kind)}`);
    }
  }

  profile.push(`OFFICE_MACHINE_RECORD=${value("OFFICE_MACHINE_RECORD")}`, `OFFICE_MACHINE_DIR=${value("OFFICE_MACHINE_DIR")}`, "MISE_AUTO_INSTALL=0", "MISE_NOT_FOUND_AUTO_INSTALL=0");
  const defaultCodex = join(home, ".codex");
  const codex = resolve((yield* optional("CODEX_HOME")) || defaultCodex);

  if (codex !== defaultCodex) {
    profile.push(`CODEX_HOME=${codex}`);
  }
  const bun = resolve((yield* optional("BUN_INSTALL")) || join(home, ".bun"), "bin");
  const path = [dirname(office.launcher), join(home, ".local/bin"), join(mise("DATA"), "shims"), bun];

  return { command: office.launcher, path: [...new Set(path)].join(":"), profile } satisfies LaunchProfile;
});

/** The unit lines for running a package script with the verified machine environment. */
export function packageLaunch(launch: LaunchProfile, office: Pick<OfficeInfo, "dir" | "name">, dir: string, script: string): string {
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

  return [...launch.profile.map(line => `Environment=${quoted(line)}`), `ExecStart=${args.map(argument).join(" ")}`].join("\n");
}
