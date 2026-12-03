// Installs the office's pinned mise for `bin/scratch-office up`. Tool sync requires the exact
// template pin even when the host runs a newer mise. The pin holds the linux-x64 file's digest, so
// only another platform asks GitHub's API (60 requests an hour without a login) for the release.
import * as BunServices from "@effect/platform-bun/BunServices";
import { Effect } from "effect";

import { installMise, miseAsset } from "../src/features/tools/mise-bootstrap.ts";
import { GitHubReleases } from "../src/features/tools/github-releases.ts";
import { Mise } from "../src/features/tools/mise/mise.ts";
import { httpClient } from "../src/lib/http.ts";
import { OfficeError } from "../src/office.ts";
import { defaultPins } from "../src/versions.ts";

const { version, digest } = defaultPins.mise;
const name = `mise-v${version}-linux-x64`;

const pinned = {
  tag_name: `v${version}`, target_commitish: "", prerelease: false, draft: false, published_at: null,
  assets: [{ name, state: "uploaded", digest, browser_download_url: `https://github.com/jdx/mise/releases/download/v${version}/${name}` }],
};

await Effect.runPromise(Effect.gen(function* () {
  const release = miseAsset(version) === name ? pinned : yield* (yield* GitHubReleases).release("jdx/mise", `v${version}`);

  if (!release) {
    return yield* new OfficeError({ message: `mise ${version} release not found` });
  }
  const candidate = { version, published: release.published_at ?? "", release };

  yield* installMise(candidate);
}).pipe(Effect.provide([GitHubReleases.layer, Mise.layer]), Effect.provide([BunServices.layer, httpClient])));
