// GitHubReleases' live implementation (github-releases.ts): GitHub's REST API and ghcr.io over the
// CLI's HTTP client, without a login.
import { join } from "node:path";
import { Effect, FileSystem, Option, Result, Schema } from "effect";
import type { Context } from "effect";
import * as Headers from "effect/http/Headers";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { OfficeError } from "../../office.ts";
import { decode, openDecodeOptions, parseJson } from "../../parse.ts";
import { atomicWrite } from "../../lib/atomic-write.ts";
import { sha256Hex, transportFailure } from "./download.ts";

export const Release = Schema.Struct({
  tag_name: Schema.String,
  /** The commit the release was made from (the release workflow passes the full SHA), or a branch. */
  target_commitish: Schema.String,
  prerelease: Schema.Boolean,
  draft: Schema.Boolean,
  published_at: Schema.NullOr(Schema.String),
  assets: Schema.mutable(Schema.Array(Schema.Struct({ name: Schema.String, state: Schema.String, digest: Schema.optional(Schema.NullOr(Schema.String)), browser_download_url: Schema.String }))),
});

export type Release = typeof Release.Type;

/** What a request got back: its status, body and the headers office reads. */
type Got = { status: number; body: string; link: string | undefined; etag: string | undefined; digest: string | undefined };

/** How long a request to GitHub or its registry may take. */
const requestTimeoutMs = 30_000;

const send = Effect.fnUntraced(function* (request: HttpClientRequest.HttpClientRequest) {
  const client = yield* HttpClient.HttpClient;
  const unreachable = (reason: string) => new OfficeError({ message: `couldn't reach ${new URL(request.url).host}: ${reason}` });

  return yield* Effect.gen(function* () {
    const response = yield* client.execute(request);
    const header = (name: string) => Option.getOrUndefined(Headers.get(response.headers, name));

    return { status: response.status, body: yield* response.text, link: header("link"), etag: header("etag"), digest: header("docker-content-digest") } satisfies Got;
  }).pipe(
    Effect.catchTag("HttpClientError", (error) => Effect.fail(unreachable(transportFailure(error)))),
    Effect.timeoutOrElse({ duration: requestTimeoutMs, orElse: () => Effect.fail(unreachable(`no answer within ${requestTimeoutMs / 1000} seconds`)) }),
  );
});

function getJson(url: string, headers: Record<string, string>) {
  return send(HttpClientRequest.get(url, { headers: { "user-agent": "office", ...headers } }));
}

const githubHeaders = { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" };

/** A checked answer from GitHub's API, and the URL of its next page. */
type Answer<Value> = { value: Value; next: string | undefined };

/** The answer to a GET on GitHub's API without a login; undefined for a 404. */
function githubAnswer<S extends Schema.ConstraintDecoder<unknown>>({ status, body, link }: Got, schema: S, what: string): Effect.Effect<Answer<S["Type"]> | undefined, OfficeError> {
  return Effect.gen(function* () {
    if (status === 404) {
      return undefined;
    }

    if (status === 403 || status === 429) {
      return yield* new OfficeError({ message: `GitHub refused the request for ${what} (HTTP ${status}, probably its rate limit for requests without a login)` });
    }

    if (status !== 200) {
      return yield* new OfficeError({ message: `GitHub answered HTTP ${status} for ${what}` });
    }

    const unexpected = (reason: string) => new OfficeError({ message: `GitHub's answer for ${what} has an unexpected shape: ${reason}` });
    const json = yield* Effect.try({ try: (): unknown => JSON.parse(body), catch: (error) => unexpected(error instanceof Error ? error.message : String(error)) });
    const result = decode(schema, json, openDecodeOptions);

    if (Result.isFailure(result)) {
      return yield* unexpected(result.failure[0] ?? "");
    }

    return { value: result.success, next: link?.match(/<([^>]+)>;\s*rel="next"/)?.[1] };
  });
}

const Page = Schema.mutable(Schema.Array(Release));
const CachedPage = Schema.Struct({ etag: Schema.String, value: Page, next: Schema.optionalKey(Schema.String) });

/** A cached page; undefined when it is missing or incomplete, so the whole page is requested. */
const readPage = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  const text = yield* fs.readFileString(path).pipe(Effect.orElseSucceed(() => undefined));

  if (text === undefined) {
    return undefined;
  }

  const result = Result.flatMap(parseJson(text), (document) => decode(CachedPage, document, openDecodeOptions));

  return Result.getOrUndefined(result);
});

const releasePage = Effect.fnUntraced(function* (url: string, repo: string, cacheDir?: string) {
  const path = cacheDir === undefined ? undefined : join(cacheDir, `${yield* sha256Hex(new TextEncoder().encode(url))}.json`);
  const cached = path === undefined ? undefined : yield* readPage(path);
  const response = yield* getJson(url, cached ? { ...githubHeaders, "if-none-match": cached.etag } : githubHeaders);

  if (response.status === 304 && cached) {
    return { value: cached.value, next: cached.next } satisfies Answer<Array<Release>>;
  }

  const answer = yield* githubAnswer(response, Page, `${repo}'s releases`);

  if (answer === undefined) {
    return yield* new OfficeError({ message: `GitHub has no repository ${repo}` });
  }

  const { etag } = response;

  // Cache writes are optional; the release lookup succeeded.
  if (path !== undefined && etag) {
    yield* atomicWrite(path, JSON.stringify({ ...answer, etag })).pipe(Effect.ignore);
  }

  return answer;
});

const TokenAnswer = Schema.Struct({ token: Schema.String });

const imageDigest = function* (image: string, version: string) {
  const token = yield* getJson(`https://ghcr.io/token?scope=repository:${image}:pull`, {});

  if (token.status !== 200) {
    return yield* new OfficeError({ message: `ghcr.io refused an anonymous token (HTTP ${token.status})` });
  }

  const parsed = yield* Effect.try({ try: () => decode(TokenAnswer, JSON.parse(token.body), openDecodeOptions), catch: () => undefined }).pipe(Effect.orElseSucceed(() => undefined));

  if (parsed === undefined || Result.isFailure(parsed)) {
    return yield* new OfficeError({ message: "ghcr.io's token answer has an unexpected shape" });
  }

  const response = yield* send(HttpClientRequest.head(`https://ghcr.io/v2/${image}/manifests/${version}`, {
    headers: {
      authorization: `Bearer ${parsed.success.token}`,
      accept: [
        "application/vnd.oci.image.index.v1+json",
        "application/vnd.docker.distribution.manifest.list.v2+json",
        "application/vnd.oci.image.manifest.v1+json",
        "application/vnd.docker.distribution.manifest.v2+json",
      ].join(", "),
    },
  }));

  if (response.status === 404) {
    return undefined;
  }

  if (response.status < 200 || response.status >= 300) {
    return yield* new OfficeError({ message: `ghcr.io answered HTTP ${response.status} for ${image}:${version}` });
  }

  return response.digest;
};

/** The service answering from GitHub's API at `api` and ghcr.io, with the HTTP client and file system in `services`. */
export function make(api: string, services: Context.Context<HttpClient.HttpClient | FileSystem.FileSystem>) {
  return {
    releases: Effect.fn("GitHubReleases.releases")(function* (repo: string, { pages = 1, cache }: { readonly pages?: number; readonly cache?: string } = {}) {
      const found: Array<Release> = [];
      let next: string | undefined = `${api}/repos/${repo}/releases?per_page=100`;

      for (let page = 0; page < pages && next !== undefined; page++) {
        const answer: Answer<Array<Release>> = yield* releasePage(next, repo, cache);

        found.push(...answer.value);
        next = answer.next;
      }

      return found;
    }, Effect.provideContext(services)),
    release: Effect.fn("GitHubReleases.release")(function* (repo: string, tag: string) {
      const response = yield* getJson(`${api}/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`, githubHeaders);

      return (yield* githubAnswer(response, Release, `${repo}'s release ${tag}`))?.value;
    }, Effect.provideContext(services)),
    imageDigest: Effect.fn("GitHubReleases.imageDigest")(imageDigest, Effect.provideContext(services)),
  };
}
