import { join, resolve } from "node:path";

import { Effect, FileSystem, PlatformError } from "effect";

import { home as homeFolder } from "./lib/env.ts";
import { OfficeError } from "./office-error.ts";
import { resolveTools } from "./schema.ts";
import type { OfficeConfig, ResolvedTools } from "./schema.ts";

export { OfficeError };

export type PackageEntry = OfficeConfig["packages"][number];

export type Office = {
  dir: string;
  name: string;
  state: string;
  /** The commit identity and HTTPS credentials the owner sets; undefined leaves git's own config. */
  git: OfficeConfig["git"];
  secrets?: OfficeConfig["secrets"];
  /** The runtimes' versions and every release age, from Tools. */
  tools: ResolvedTools;
  /** Whether package downloads go through Socket Firewall: on unless sfw's `enabled` under `tools` is false. */
  socketFirewall: boolean;
  packages: Array<PackageEntry>;
};

export function selectsPackage(office: Pick<Office, "packages">, name: string): boolean {
  return office.packages.some(pkg => pkg.name === name);
}

function expandHome(path: string, home: string): string {
  return path === "~" || path.startsWith("~/") ? join(home, path.slice(1)) : path;
}

const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });

const readText = (path: string) => Effect.flatMap(FileSystem.FileSystem, fs => Effect.map(fs.readFile(path), bytes => utf8.decode(bytes)));

export const loadOffice = Effect.fn("office.loadOffice")(function* (dir: string, config: OfficeConfig) {
  return officeFrom(dir, config, yield* homeFolder);
});

function officeFrom(dir: string, config: OfficeConfig, home: string): Office {
  const tools = resolveTools(config);

  return {
    dir,
    name: config.name,
    state: config.state === undefined ? join(home, ".local/share/office", config.name) : resolve(dir, expandHome(config.state, home)),
    git: config.git,
    secrets: config.secrets,
    tools,
    socketFirewall: tools.socketFirewall,
    packages: config.packages,
  };
}

/** Package `name`'s own folder on this machine, which only its own functions and commands get. */
export function machineData(office: Pick<Office, "state">, name: string): string {
  return join(office.state, "data", name);
}

/** Reads KEY=value lines from a state file such as secrets.env; a missing file, or one that can't be told, is empty. */
export const readEnvFile = Effect.fn("office.readEnvFile")(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;

  if (!(yield* fs.exists(path).pipe(Effect.orElseSucceed(() => false)))) {
    return {};
  }

  return Object.fromEntries(
    (yield* readText(path))
      .split("\n")
      .filter((line) => line.includes("=") && !line.startsWith("#"))
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );
}, Effect.catchIf(PlatformError.isPlatformError, (error) => Effect.fail(new OfficeError({ message: error.message }))));
