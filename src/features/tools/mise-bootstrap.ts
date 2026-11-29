import { execFileSync } from "node:child_process";
import { accessSync, closeSync, constants, openSync, readSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

import { Effect, FileSystem } from "effect";

import { plain } from "../../lib/plain.ts";
import { OfficeError } from "../../office.ts";
import { downloadTo, fileSha256 } from "./download.ts";
import { home, miseShims, xdgHome } from "../machine/paths.ts";
import type { Candidate } from "./releases.ts";
import { hostWrappers } from "./sfw.ts";

export type InstalledTool = { path: string; version: string };

export function hostToolsRoot(): string {
  return join(xdgHome("DATA"), "office/host-tools");
}

function isNative(path: string): boolean {
  let fd;

  try {
    fd = openSync(path, "r");
    const head = Buffer.alloc(2);

    return readSync(fd, head, 0, 2, 0) === 2 && head.toString("latin1") !== "#!";
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function managedMisePath(): string {
  return join(hostToolsRoot(), "bin/mise");
}

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);

    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function miseExecutable(): string | undefined {
  const managed = managedMisePath();

  if (executable(managed)) return managed;
  const skip = [resolve(hostWrappers()), miseShims()];
  const pathDirs = (process.env.PATH ?? "").split(":").filter(entry => isAbsolute(entry)).map(entry => resolve(entry)).sort();
  const dirs = new Set([join(home(), ".local/bin"), "/usr/local/bin", "/usr/bin", "/bin", ...pathDirs]);
  let script;

  for (const dir of dirs) {
    if (skip.includes(dir)) continue;
    const path = join(dir, "mise");

    if (!executable(path)) continue;

    if (isNative(path)) return path;

    if (script === undefined && reported("mise", path) !== undefined) script = path;
  }

  return script;
}

export function reported(tool: string, path: string): InstalledTool | undefined {
  try {
    const env = tool === "mise" ? { ...process.env, MISE_NO_CONFIG: "1" } : process.env;
    const text = execFileSync(path, ["--version"], { env, encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"] });
    const version = (tool === "mise" ? /^(\d+\.\d+\.\d+(?:-[\w.-]+)?)/ : /(?:^|\s)v?(\d+\.\d+\.\d+(?:-[\w.-]+)?)/).exec(text)?.[1];

    if (version !== undefined) return { path, version };
  } catch {
    // Missing, non-executable and broken installations are not usable candidates.
  }

  return undefined;
}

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
  const bin = join(yield* plain(() => hostToolsRoot()), "bin");

  yield* fs.makeDirectory(bin, { recursive: true });

  // mise is a multicall binary: a different basename is interpreted as a tool shim.
  const staging = yield* fs.makeTempDirectory({ directory: bin, prefix: ".mise-" });
  const temporary = join(staging, "mise");

  yield* Effect.gen(function* () {
    yield* downloadTo(asset.browser_download_url, name, temporary, { flag: "wx", mode: 0o755 });

    if ((yield* fileSha256(temporary)) !== wanted) return yield* new OfficeError({ message: `${name} failed SHA-256 verification; nothing was installed` });

    if ((yield* plain(() => reported("mise", temporary)))?.version !== candidate.version) return yield* new OfficeError({ message: `downloaded mise does not report ${candidate.version}; existing mise preserved` });

    yield* fs.rename(temporary, join(bin, "mise"));
  }).pipe(Effect.ensuring(fs.remove(staging, { recursive: true, force: true }).pipe(Effect.ignore)));
}, Effect.catchTag("PlatformError", (error) => Effect.fail(new OfficeError({ message: error.message }))));
