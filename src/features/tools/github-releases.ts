// What office asks of GitHub's release API and of Executor's image registry, without a login: a
// repository's releases, one release by its tag, and an image tag's digest. The live layer reads
// OFFICE_GITHUB_API_URL once and captures the HTTP client, so the methods need nothing.
import { Config, Context, Effect, type FileSystem, Layer } from "effect";
import type * as HttpClient from "effect/http/HttpClient";

import type { OfficeError } from "../../office.ts";
import type { Release } from "./github-api.ts";

export type { Release } from "./github-api.ts";

/** GitHub's API, or the server that answers it in its place that OFFICE_GITHUB_API_URL names, such as a mirror; empty means GitHub's. */
const githubApi = Config.String("OFFICE_GITHUB_API_URL").pipe(Config.withDefault(""), Config.map((url) => (url || "https://api.github.com").replace(/\/+$/, "")));

export class GitHubReleases extends Context.Service<GitHubReleases, {
  /** `repo`'s newest releases, `pages` pages of a hundred; with `cache`, a folder that keeps each page and revalidates it by its ETag. */
  readonly releases: (repo: string, options?: { readonly pages?: number; readonly cache?: string }) => Effect.Effect<Release[], OfficeError>;
  /** The release of `repo` tagged `tag`, or undefined when there is none. */
  readonly release: (repo: string, tag: string) => Effect.Effect<Release | undefined, OfficeError>;
  /** The digest of `image`'s tag `version` on ghcr.io, or undefined when the registry has no such tag. */
  readonly imageDigest: (image: string, version: string) => Effect.Effect<string | undefined, OfficeError>;
}>()("office/GitHubReleases") {
  static readonly layer = Layer.effect(GitHubReleases, Effect.gen(function* () {
    const services = yield* Effect.context<HttpClient.HttpClient | FileSystem.FileSystem>();
    // Every command builds this layer: the address is read and the HTTP code loaded on the first request, so a command that asks GitHub nothing pays for neither.
    const live = yield* Effect.cached(Effect.gen(function* () {
      const api = yield* githubApi.pipe(Effect.orDie);
      const module = yield* Effect.promise(() => import("./github-api.ts"));

      return module.make(api, services);
    }).pipe(Effect.provideContext(services)));

    return GitHubReleases.of({
      releases: (repo, options) => Effect.flatMap(live, (github) => github.releases(repo, options)),
      release: (repo, tag) => Effect.flatMap(live, (github) => github.release(repo, tag)),
      imageDigest: (image, version) => Effect.flatMap(live, (github) => github.imageDigest(image, version)),
    });
  }));
}
