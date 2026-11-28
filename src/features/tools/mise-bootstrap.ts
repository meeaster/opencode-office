import { execFileSync } from "node:child_process";
import { accessSync, closeSync, constants, mkdirSync, mkdtempSync, openSync, readSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

import { fetchBytes } from "../../lib/download.ts";
import { sha256 } from "../../lib/hash.ts";
import { OfficeError } from "../../office.ts";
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

/** Only these four Unix targets are published by office. */
export function requireHostPlatform(platform: string, arch: string): void {
  if (!["linux", "darwin"].includes(platform) || !["x64", "arm64"].includes(arch)) {
    throw new OfficeError(`host dependency installation is unsupported on ${platform}-${arch}; install mise, SOPS and age manually on PATH (on Windows, run office in WSL)`);
  }
}

export function miseAsset(version: string, platform = process.platform, arch = process.arch): string {
  requireHostPlatform(platform, arch);

  return `mise-v${version}-${platform === "darwin" ? "macos" : platform}-${arch}`;
}

export function verifyDigest(bytes: Uint8Array, digest: string | null | undefined, name: string): void {
  if (digest === undefined || digest === null || !/^sha256:[0-9a-f]{64}$/.test(digest)) {
    throw new OfficeError(`${name} has no authoritative SHA-256 digest; nothing was installed`);
  }

  if (`sha256:${sha256(bytes)}` !== digest) {
    throw new OfficeError(`${name} failed SHA-256 verification; nothing was installed`);
  }
}

export async function installMise(candidate: Candidate): Promise<void> {
  const name = miseAsset(candidate.version);
  const asset = candidate.release.assets.find((entry) => entry.name === name && entry.state === "uploaded");

  if (asset === undefined) throw new OfficeError(`mise ${candidate.version} publishes no ${name}; install mise manually on PATH`);

  if (!asset.digest) throw new OfficeError(`${name} has no authoritative digest; nothing was installed`);

  const bytes = await fetchBytes(asset.browser_download_url, name);

  verifyDigest(bytes, asset.digest, name);

  const bin = join(hostToolsRoot(), "bin");

  mkdirSync(bin, { recursive: true });

  // mise is a multicall binary: a different basename is interpreted as a tool shim.
  const staging = mkdtempSync(join(bin, ".mise-"));
  const temporary = join(staging, "mise");

  try {
    writeFileSync(temporary, bytes, { mode: 0o755, flag: "wx" });

    if (reported("mise", temporary)?.version !== candidate.version) throw new OfficeError(`downloaded mise does not report ${candidate.version}; existing mise preserved`);

    renameSync(temporary, join(bin, "mise"));
  } finally {
    rmSync(temporary, { force: true });
    rmdirSync(staging);
  }
}
