import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

import { Config, Effect, Schema } from "effect";

const xdgDefaults = { CONFIG: ".config", DATA: ".local/share", STATE: ".local/state", CACHE: ".cache" };

export type FolderKind = keyof typeof xdgDefaults;

const kinds: readonly FolderKind[] = ["CONFIG", "DATA", "STATE", "CACHE"];

/** Replace the machine record's path for tests and scratch offices. */
export const machineRecordVariable = "OFFICE_MACHINE_RECORD";

export const machineDirVariable = "OFFICE_MACHINE_DIR";

export const unitDirVariable = "OFFICE_SYSTEMD_USER_DIR";

const variables = [
  "HOME",
  ...kinds.map(kind => `XDG_${kind}_HOME` as const),
  ...kinds.map(kind => `MISE_${kind}_DIR` as const),
  machineDirVariable,
  machineRecordVariable,
  unitDirVariable,
  "BUN_INSTALL",
] as const;

/** The variables the machine's folders come from; an unset or empty one is left out. */
export type MachineEnvironment = { readonly HOME: string } & { readonly [Name in (typeof variables)[number]]?: string | undefined };

const ByKind = Schema.Struct({ CONFIG: Schema.String, DATA: Schema.String, STATE: Schema.String, CACHE: Schema.String });

export const MachineFolders = Schema.Struct({
  /** `$HOME` first, as the shells that source the environment file read it. */
  home: Schema.String,
  /** `$XDG_<KIND>_HOME` when absolute, else its default under the home folder. */
  xdg: ByKind,
  /** mise's folders: `$MISE_<KIND>_DIR`, else `mise` in the XDG folder. */
  mise: ByKind,
  /** The office tool's data folder on this machine: `$OFFICE_MACHINE_DIR`, else `$XDG_DATA_HOME/office`. */
  machineDir: Schema.String,
  /** The machine record: `$OFFICE_MACHINE_RECORD`, else `$XDG_DATA_HOME/office/machine.json`. */
  machineRecord: Schema.String,
  /** The environment file the user's shell (and the server's unit) sources. */
  envFile: Schema.String,
  /** mise's shims on this machine, as mise finds its data folder. */
  miseShims: Schema.String,
  /** Where OpenCode's installer puts the `opencode` command. */
  opencodeBin: Schema.String,
  /** Where Bun's installer puts `bun`. */
  bunBin: Schema.String,
  /** The systemd user unit folder office writes: `$OFFICE_SYSTEMD_USER_DIR`, else `$XDG_CONFIG_HOME/systemd/user`. */
  systemdUser: Schema.String,
});

export interface MachineFolders extends Schema.Schema.Type<typeof MachineFolders> {}

/** The machine's folders as `env` names them. */
export function foldersOf(env: MachineEnvironment): MachineFolders {
  const home = env.HOME;
  const byKind = (folder: (kind: FolderKind) => string) => ({ CONFIG: folder("CONFIG"), DATA: folder("DATA"), STATE: folder("STATE"), CACHE: folder("CACHE") });

  const xdg = byKind(kind => {
    const value = env[`XDG_${kind}_HOME`];

    return value && isAbsolute(value) ? resolve(value) : join(home, xdgDefaults[kind]);
  });

  const mise = byKind(kind => resolve(env[`MISE_${kind}_DIR`] || join(xdg[kind], "mise")));
  const machineDir = env[machineDirVariable] || join(xdg.DATA, "office");

  return {
    home,
    xdg,
    mise,
    machineDir,
    machineRecord: env[machineRecordVariable] || join(xdg.DATA, "office/machine.json"),
    envFile: join(machineDir, "env.sh"),
    miseShims: join(mise.DATA, "shims"),
    opencodeBin: join(home, ".opencode/bin"),
    bunBin: resolve(env.BUN_INSTALL || join(home, ".bun"), "bin"),
    systemdUser: env[unitDirVariable] || join(xdg.CONFIG, "systemd/user"),
  };
}

/** An XDG folder as it is with no variable set. */
export function xdgDefault(folders: Pick<MachineFolders, "home">, kind: FolderKind): string {
  return join(folders.home, xdgDefaults[kind]);
}

/** A mise folder as it is with no `MISE_*` variable set. */
export function miseDefault(folders: Pick<MachineFolders, "xdg">, kind: FolderKind): string {
  return resolve(join(folders.xdg[kind], "mise"));
}

const variable = (name: string) => Config.String(name).pipe(Config.withDefault(""));

/** This machine's folders, from the environment as the running program's `ConfigProvider` gives it. */
export const machineFolders: Effect.Effect<MachineFolders> = Effect.gen(function* () {
  const env: Record<string, string> = {};

  for (const name of variables) {
    const value = yield* variable(name);

    if (value !== "") env[name] = value;
  }

  return foldersOf({ ...env, HOME: env.HOME ?? (yield* Effect.sync(homedir)) });
}).pipe(Effect.orDie, Effect.withSpan("machine.machineFolders"));

/**
 * This machine's folders, read from `process.env` now: only for code a still-plain caller holds
 * (a package's `host.timers`, the machine record's reads under them). Effect code reads `machineFolders`.
 */
export function hostFolders(): MachineFolders {
  return foldersOf({ ...process.env, HOME: process.env.HOME || homedir() });
}
