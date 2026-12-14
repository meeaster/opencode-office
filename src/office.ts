import { join, resolve } from "node:path";

import { Effect, FileSystem, PlatformError } from "effect";

import { home as homeFolder } from "./lib/env.ts";
import { machineFile, readMachineFile, socketFirewallOn } from "./machine-file.ts";
import { OfficeError } from "./office-error.ts";
import { resolveTools } from "./schema.ts";
import type { OfficeConfig, ResolvedTools } from "./schema.ts";

export { OfficeError };

export type PackageEntry = OfficeConfig["packages"][number];

/**
 * The office's OpenCode server, on this machine and managed by office. `url` is the
 * server as the host reaches it, `containerUrl` as Executor and the office's other containers do,
 * and `directory` the office's path as the server sees it, where sessions start.
 */
type OpencodeServer = { url: string; containerUrl: string; directory: string; envCommands: Record<string, string>; listenHost?: "0.0.0.0" };

export type Office = {
  dir: string;
  name: string;
  state: string;
  opencode: OpencodeServer | undefined;
  /** The commit identity and HTTPS credentials the owner sets; undefined leaves git's own config. */
  git: OfficeConfig["git"];
  secrets?: OfficeConfig["secrets"];
  /** The runtimes' versions and every release age, from Tools. */
  tools: ResolvedTools;
  /** Whether package downloads go through Socket Firewall: on while the machine file has its sfw line (src/machine-file.ts). */
  socketFirewall: boolean;
  plugins: Array<{ name: string; url: string; ref?: string }>;
  packages: Array<PackageEntry>;
};

// A host server on loopback is reached from containers through Docker's name for the host.
const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);

function opencodeServer(config: NonNullable<OfficeConfig["opencode"]>, dir: string): OpencodeServer {
  const url = new URL(config.url);
  const containerUrl = new URL(url);

  if (loopback.has(url.hostname)) {
    containerUrl.hostname = "host.docker.internal";
  }

  return { url: url.origin, containerUrl: containerUrl.origin, directory: dir, envCommands: config.env_commands ?? {}, listenHost: config.listen_host };
}

function expandHome(path: string, home: string): string {
  return path === "~" || path.startsWith("~/") ? join(home, path.slice(1)) : path;
}

const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });

const readText = (path: string) => Effect.flatMap(FileSystem.FileSystem, fs => Effect.map(fs.readFile(path), bytes => utf8.decode(bytes)));

export const loadOffice = Effect.fn("office.loadOffice")(function* (dir: string, config: OfficeConfig) {
  return officeFrom(dir, config, yield* homeFolder, socketFirewallOn(yield* readMachineFile(dir).pipe(Effect.mapError(error => new OfficeError({ message: `${machineFile} can't be read: ${error.message}` })))));
});

function officeFrom(dir: string, config: OfficeConfig, home: string, socketFirewall: boolean): Office {
  const tools = resolveTools(config);

  return {
    dir,
    name: config.name,
    state: config.state === undefined ? join(home, ".local/share/office", config.name) : resolve(dir, expandHome(config.state, home)),
    opencode: config.opencode === undefined ? undefined : opencodeServer(config.opencode, dir),
    git: config.git,
    secrets: config.secrets,
    tools,
    socketFirewall,
    plugins: config.plugins.map((plugin) => ({ name: plugin.name, url: plugin.repo, ref: plugin.ref })),
    packages: config.packages,
  };
}

/**
 * The office's one Executor key, `EXECUTOR_TOKEN` and `EXECUTOR_ORGANIZATION`, which OpenCode, `office
 * apps deploy` and the office's own services use.
 */
export function executorEnvFile(office: Office): string {
  return join(office.state, "office-executor.env");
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
