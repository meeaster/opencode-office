// The mise the office runs its shared tools with is a pinned runtime like the others: office.yaml's
// `tools.mise` (and office.lock's digest) is what the office wants next, applied.json's is what it
// runs (src/features/tools/registry.ts). `office setup --install-deps` installs the version it runs;
// `office up --upgrade` installs a bump in host-tools and only then records it as applied.
import { Effect } from "effect";

import type { Lock } from "../../../lock-schema.ts";
import { OfficeError } from "../../../office.ts";
import type { Office } from "../../../office.ts";
import { progress } from "../../../report/index.ts";
import { claim, consentCommand } from "../../machine/record.ts";
import { machineFolders } from "../../machine/paths.ts";
import { GitHubReleases } from "../github-releases.ts";
import { installMise } from "../mise-bootstrap.ts";
import { hostMise, misePin } from "../registry.ts";
import { hostPlatform, readApplied, wantedPins, writeApplied } from "../runtime-pins.ts";
import { managedMisePath } from "../tools-root.ts";

/** The mise the shared tools of `office` run (`misePin`), with the digest office.lock or applied.json records for it, when one does. */
export const pinnedMise = Effect.fn("pinnedMise.pinnedMise")(function* (office: Office) {
  const { version } = yield* misePin(office);
  const applied = (yield* readApplied(office))?.pins.mise;
  const wanted = yield* wantedPins(office).pipe(Effect.map(pins => pins.mise), Effect.orElseSucceed(() => undefined));

  return { version, digest: [applied, wanted].find(pin => pin?.version === version)?.digest };
});

/** The SHA-256 a pin records for this machine's mise file, in hex: office.lock records linux-x64's only. */
export function lockedDigest(pin: { digest: string | undefined }): string | undefined {
  return hostPlatform() === "linux-x64" ? pin.digest?.replace(/^sha256:/, "") : undefined;
}

/** mise `version`'s release on GitHub, to install. */
export const miseRelease = Effect.fn("pinnedMise.miseRelease")(function* (version: string) {
  const release = yield* (yield* GitHubReleases).release("jdx/mise", `v${version}`);

  if (release === undefined) {
    return yield* new OfficeError({ message: `mise ${version}, the version this office runs, has no release on GitHub (jdx/mise v${version})` });
  }

  return { version, published: release.published_at ?? "at an unknown time", release };
});

/**
 * `office up --upgrade`'s move of the office's mise from the applied `from` to `pin`: unless the
 * host's mise already reports it, installs it in host-tools, checked against office.lock, then
 * records it as applied, after which the shared tools run it. Installing replaces a file outside
 * the office, so it needs this machine's consent; without it, or when any check fails, nothing is
 * recorded and the shared tools keep running `from`.
 */
export const applyMise = Effect.fn("pinnedMise.applyMise")(function* (office: Office, from: string, pin: Lock["mise"]) {
  const lines: Array<string> = [];

  if ((yield* hostMise()).version !== pin.version) {
    if ((yield* claim(office)).kind !== "ours") {
      return yield* new OfficeError({ message: `mise ${pin.version} isn't installed, and office installs it in its host-tools only once you agree that it manages this machine; run ${consentCommand}, then office up --upgrade. The shared tools keep running mise ${from}` });
    }
    const locked = lockedDigest(pin);

    yield* progress(`installing mise ${pin.version}`);
    yield* installMise(yield* miseRelease(pin.version), locked);
    lines.push(`installed mise ${pin.version} in ${managedMisePath(yield* machineFolders)}, checked against ${locked === undefined ? "its release's SHA-256" : "office.lock"}`);
  }

  const applied = yield* readApplied(office);

  if (applied !== undefined) {
    yield* writeApplied(office, { ...applied.pins, mise: pin });
  }

  return lines;
});
