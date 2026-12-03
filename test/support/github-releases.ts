// GitHub's releases and Executor's registry in memory, for tests of what office does with what they
// answer. Provide `layer` inside `run(...)`; `asked` lists each request in order. The world is read
// at each request, so a test can change it between runs.
import { Effect, Layer } from "effect";

import { GitHubReleases } from "../../src/features/tools/github-releases.ts";
import type { Release } from "../../src/features/tools/github-releases.ts";
import { OfficeError } from "../../src/office.ts";

/** What GitHub or the registry can fail with instead of answering. */
export type Failure = "rate limited" | "not found" | "offline";

export type FakeWorld = {
  /** Each repository's releases, newest first as GitHub lists them. */
  releases?: Record<string, ReadonlyArray<Release>>;
  /** Each image tag's digest, keyed `image:version`. */
  images?: Record<string, string>;
  /** A repository or image that fails instead of answering. */
  failing?: Record<string, Failure>;
};

/** A release as GitHub's API gives it: `assets` maps each uploaded file to its digest. */
export function githubRelease(tag: string, published: string | null, { assets = {}, commit = "main", prerelease = false, draft = false }: { assets?: Record<string, string | null>; commit?: string; prerelease?: boolean; draft?: boolean } = {}): Release {
  return {
    tag_name: tag,
    target_commitish: commit,
    prerelease,
    draft,
    published_at: published,
    assets: Object.entries(assets).map(([name, digest]) => ({ name, state: "uploaded", digest, browser_download_url: `https://example.invalid/${tag}/${name}` })),
  };
}

/** The failure the live layer reports for `failure` of a request for `what` on `host`. */
function failed(failure: Exclude<Failure, "not found">, host: string, what: string): OfficeError {
  if (failure === "offline") {
    return new OfficeError({ message: `couldn't reach ${host}: Unable to connect. Is the computer able to access the url?` });
  }

  return new OfficeError({ message: host === "ghcr.io" ? "ghcr.io refused an anonymous token (HTTP 429)" : `GitHub refused the request for ${what} (HTTP 403, probably its rate limit for requests without a login)` });
}

export function fakeGitHubReleases(world: FakeWorld = {}) {
  const asked: Array<string> = [];

  /** The failure `key` is set to fail with, as the live layer words it; "not found" is each method's own answer. */
  const refused = (key: string, host: string, what: string) => {
    const failure = world.failing?.[key];

    return failure === "rate limited" || failure === "offline" ? failed(failure, host, what) : undefined;
  };

  const layer = Layer.succeed(GitHubReleases, GitHubReleases.of({
    releases: (repo, { pages = 1 } = {}) => Effect.suspend(() => {
      asked.push(`releases ${repo}`);

      const failure = refused(repo, "api.github.com", `${repo}'s releases`);
      const listed = world.releases?.[repo];

      if (failure !== undefined) {
        return Effect.fail(failure);
      }

      if (listed === undefined || world.failing?.[repo] === "not found") {
        return Effect.fail(new OfficeError({ message: `GitHub has no repository ${repo}` }));
      }

      return Effect.succeed(listed.slice(0, pages * 100));
    }),
    release: (repo, tag) => Effect.suspend(() => {
      asked.push(`release ${repo} ${tag}`);

      const failure = refused(repo, "api.github.com", `${repo}'s release ${tag}`);

      if (failure !== undefined) {
        return Effect.fail(failure);
      }

      return Effect.succeed(world.failing?.[repo] === "not found" ? undefined : world.releases?.[repo]?.find((release) => release.tag_name === tag));
    }),
    imageDigest: (image, version) => Effect.suspend(() => {
      asked.push(`image ${image}:${version}`);

      const failure = refused(image, "ghcr.io", `${image}:${version}`);

      if (failure !== undefined) {
        return Effect.fail(failure);
      }

      return Effect.succeed(world.failing?.[image] === "not found" ? undefined : world.images?.[`${image}:${version}`]);
    }),
  }));

  return { layer, asked };
}
