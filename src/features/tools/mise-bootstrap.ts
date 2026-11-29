import { accessSync, constants } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

import { Config, Effect, FileSystem, Option } from "effect";

import { OfficeError } from "../../office.ts";
import { downloadTo, fileSha256 } from "./download.ts";
import { machineFolders, type MachineFolders } from "../machine/paths.ts";
import type { Candidate } from "./releases.ts";
import { runCommand } from "./process.ts";
import { hostWrappers } from "./sfw.ts";

export type InstalledTool = { path: string; version: string };

export function hostToolsRoot(folders: Pick<MachineFolders, "xdg">): string {
  return join(folders.xdg.DATA, "office/host-tools");
}

/** Whether `path` is a compiled program rather than a script: it doesn't start with `#!`. */
const isNative = (path: string) => Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const head = yield* Effect.scoped(Effect.flatMap(fs.open(path, { flag: "r" }), file => file.readAlloc(2)));

  return Option.isSome(head) && head.value.length === 2 && new TextDecoder("latin1").decode(head.value) !== "#!";
}).pipe(Effect.orElseSucceed(() => false));

export function managedMisePath(folders: Pick<MachineFolders, "xdg">): string {
  return join(hostToolsRoot(folders), "bin/mise");
}

// FileSystem's access checks no execute permission.
const executable = (path: string) => Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;

  yield* Effect.try(() => accessSync(path, constants.X_OK));

  return (yield* fs.stat(path)).type === "File";
}).pipe(Effect.orElseSucceed(() => false));

/** The mise office runs: its private copy in host-tools, else a native mise in a usual folder or on PATH, else a script that reports a version. */
export const miseExecutable = Effect.fn("miseBootstrap.miseExecutable")(function* () {
  const folders = yield* machineFolders;
  const managed = managedMisePath(folders);

  if (yield* executable(managed)) return managed;
  const skip = [resolve(hostWrappers(folders)), folders.miseShims];
  const pathVariable = yield* Config.String("PATH").pipe(Config.withDefault(""), Effect.orDie);
  const pathDirs = pathVariable.split(":").filter(entry => isAbsolute(entry)).map(entry => resolve(entry)).sort();
  const dirs = new Set([join(folders.home, ".local/bin"), "/usr/local/bin", "/usr/bin", "/bin", ...pathDirs]);
  let script: string | undefined;

  for (const dir of dirs) {
    if (skip.includes(dir)) continue;
    const path = join(dir, "mise");

    if (!(yield* executable(path))) continue;

    if (yield* isNative(path)) return path;

    if (script === undefined && (yield* reported("mise", path)) !== undefined) script = path;
  }

  return script;
});

/** The version `path` reports for `tool`; undefined for a missing, non-executable or broken installation. */
export const reported = Effect.fn("miseBootstrap.reported")(function* (tool: string, path: string) {
  const ran = yield* runCommand([path, "--version"], { env: tool === "mise" ? { MISE_NO_CONFIG: "1" } : {}, extendEnv: true, timeout: 30_000 });
  const version = ran.status === 0 ? (tool === "mise" ? /^(\d+\.\d+\.\d+(?:-[\w.-]+)?)/ : /(?:^|\s)v?(\d+\.\d+\.\d+(?:-[\w.-]+)?)/).exec(ran.stdout)?.[1] : undefined;

  return version === undefined ? undefined : { path, version } satisfies InstalledTool;
});

/** Why office installs no host dependencies on `platform`-`arch`: only these four Unix targets are published by office. */
export function unsupportedHost(platform: string, arch: string): OfficeError | undefined {
  if (!["linux", "darwin"].includes(platform) || !["x64", "arm64"].includes(arch)) {
    return new OfficeError({ message: `host dependency installation is unsupported on ${platform}-${arch}; install mise, SOPS and age manually on PATH (on Windows, run office in WSL)` });
  }

  return undefined;
}

/** The name of mise's release file for a supported host (`unsupportedHost`). */
export function miseAsset(version: string, platform = process.platform, arch = process.arch): string {
  return `mise-v${version}-${platform === "darwin" ? "macos" : platform}-${arch}`;
}

/** The SHA-256 a release's `digest` states, in hex; undefined when it states none office trusts. */
export function authoritativeDigest(digest: string | null | undefined): string | undefined {
  return digest !== undefined && digest !== null && /^sha256:[0-9a-f]{64}$/.test(digest) ? digest.slice("sha256:".length) : undefined;
}

/**
 * Installs `candidate`'s mise in host-tools: downloaded into a hidden folder beside its final
 * place, checked against the release's SHA-256 and its own `--version`, then renamed into place.
 * The download is removed whatever the outcome; an existing mise stays unless every check passed.
 */
export const installMise = Effect.fn("miseBootstrap.installMise")(function* (candidate: Candidate) {
  const unsupported = unsupportedHost(process.platform, process.arch);

  if (unsupported !== undefined) return yield* unsupported;

  const name = miseAsset(candidate.version);
  const asset = candidate.release.assets.find((entry) => entry.name === name && entry.state === "uploaded");

  if (asset === undefined) return yield* new OfficeError({ message: `mise ${candidate.version} publishes no ${name}; install mise manually on PATH` });

  if (!asset.digest) return yield* new OfficeError({ message: `${name} has no authoritative digest; nothing was installed` });

  const wanted = authoritativeDigest(asset.digest);

  if (wanted === undefined) return yield* new OfficeError({ message: `${name} has no authoritative SHA-256 digest; nothing was installed` });

  const fs = yield* FileSystem.FileSystem;
  const bin = join(hostToolsRoot(yield* machineFolders), "bin");

  yield* fs.makeDirectory(bin, { recursive: true });

  // mise is a multicall binary: a different basename is interpreted as a tool shim.
  const staging = yield* fs.makeTempDirectory({ directory: bin, prefix: ".mise-" });
  const temporary = join(staging, "mise");

  yield* Effect.gen(function* () {
    yield* downloadTo(asset.browser_download_url, name, temporary, { flag: "wx", mode: 0o755 });

    if ((yield* fileSha256(temporary)) !== wanted) return yield* new OfficeError({ message: `${name} failed SHA-256 verification; nothing was installed` });

    if ((yield* reported("mise", temporary))?.version !== candidate.version) return yield* new OfficeError({ message: `downloaded mise does not report ${candidate.version}; existing mise preserved` });

    yield* fs.rename(temporary, join(bin, "mise"));
  }).pipe(Effect.ensuring(fs.remove(staging, { recursive: true, force: true }).pipe(Effect.ignore)));
}, Effect.catchTag("PlatformError", (error) => Effect.fail(new OfficeError({ message: error.message }))));
