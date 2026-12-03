import { Effect } from "effect";

import { OfficeError } from "../../office.ts";
import { downloadFile } from "./download.ts";
import { machineFolders } from "../machine/paths.ts";
import { managedMisePath } from "./tools-root.ts";
import type { Candidate } from "./releases.ts";
import { runCommand } from "./process.ts";
import { Mise } from "./mise/mise.ts";

export type InstalledTool = { path: string; version: string };

/** The version the program at `path` reports (any of the office's tools but mise, which `Mise.version` reads); undefined for a missing, non-executable or broken installation. */
export const reported = Effect.fn("miseBootstrap.reported")(function* (path: string) {
  // Without the variable, sops asks GitHub for its latest release before printing its version; no other tool reads it.
  const ran = yield* runCommand([path, "--version"], { env: { SOPS_DISABLE_VERSION_CHECK: "1" }, extendEnv: true, timeout: 30_000 });
  const version = ran.status === 0 ? /(?:^|\s)v?(\d+\.\d+\.\d+(?:-[\w.-]+)?)/.exec(ran.stdout)?.[1] : undefined;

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
 * Installs `candidate`'s mise in host-tools, checked against `locked` (office.lock's SHA-256 of this
 * machine's file, in hex) when given, else the release's, and its own `--version`, before it
 * replaces anything (`downloadFile`): an existing mise stays unless every check passed.
 */
export const installMise = Effect.fn("miseBootstrap.installMise")(function* (candidate: Pick<Candidate, "version" | "release">, locked?: string) {
  const unsupported = unsupportedHost(process.platform, process.arch);

  if (unsupported !== undefined) {
    return yield* unsupported;
  }

  const name = miseAsset(candidate.version);
  const asset = candidate.release.assets.find((entry) => entry.name === name && entry.state === "uploaded");

  if (asset === undefined) {
    return yield* new OfficeError({ message: `mise ${candidate.version} publishes no ${name}; install mise manually on PATH` });
  }

  if (locked === undefined && !asset.digest) {
    return yield* new OfficeError({ message: `${name} has no authoritative digest; nothing was installed` });
  }

  const wanted = locked ?? authoritativeDigest(asset.digest);

  if (wanted === undefined) {
    return yield* new OfficeError({ message: `${name} has no authoritative SHA-256 digest; nothing was installed` });
  }

  const path = managedMisePath(yield* machineFolders);

  yield* downloadFile(asset.browser_download_url, path, {
    what: name,
    mode: 0o755,
    sha256: { expected: wanted, mismatch: () => new OfficeError({ message: locked === undefined ? `${name} failed SHA-256 verification; nothing was installed` : `${name} doesn't match office.lock's SHA-256; nothing was installed` }) },
    check: (staged) => Effect.gen(function* () {
      if ((yield* (yield* Mise).version(staged)) !== candidate.version) {
        return yield* new OfficeError({ message: `downloaded mise does not report ${candidate.version}; existing mise preserved` });
      }
    }),
  });
}, Effect.catchTag("PlatformError", (error) => Effect.fail(new OfficeError({ message: error.message }))));
