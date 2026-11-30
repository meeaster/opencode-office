// Looks up the releases of the five tools office.yaml pins, on GitHub and (for Executor's image)
// its registry, without a login. Each tool's releases are filtered by tag to the line the office
// runs, aged against the office's minimum release age, and the highest version wins.
import { join } from "node:path";
import { Config, Effect, FileSystem, Option, Result, Schema } from "effect";
import * as Headers from "effect/http/Headers";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { OfficeError } from "../../office.ts";
import { decode, openDecodeOptions } from "../../parse.ts";
import type { HostPlatform } from "../../lock-schema.ts";
import type { PinnedTool } from "../../schema.ts";
import { atomicWrite } from "../../lib/atomic-write.ts";
import { compareVersions, type Pin } from "../../versions.ts";
import { sha256Hex, transportFailure } from "./download.ts";

type Source = {
  repo: string;
  /** Matches the tags of the line the office runs; the first group is the version. */
  tag: RegExp;
  /** Executor marks its v2 releases as pre-releases; the others' pre-releases don't count. */
  prereleases: boolean;
  /** The release file the image downloads, whose digest GitHub reports; Executor is an image instead. */
  asset: ((version: string) => string) | undefined;
  /** For a tool the office also installs on its machine, each platform's release file. */
  platforms: Record<HostPlatform, string> | undefined;
};

const sources: Record<PinnedTool, Source> = {
  codex: { repo: "openai/codex", tag: /^rust-v(\d+\.\d+\.\d+)$/, prereleases: false, asset: () => "codex-package-x86_64-unknown-linux-musl.tar.gz", platforms: undefined },
  opencode: { repo: "anomalyco/opencode", tag: /^v(\d+\.\d+\.\d+)$/, prereleases: false, asset: () => "opencode-linux-x64.tar.gz", platforms: undefined },
  claude: { repo: "anthropics/claude-code", tag: /^v(\d+\.\d+\.\d+)$/, prereleases: false, asset: () => "claude-linux-x64.tar.gz", platforms: undefined },
  mise: { repo: "jdx/mise", tag: /^v(\d+\.\d+\.\d+)$/, prereleases: false, asset: (version) => `mise-v${version}-linux-x64`, platforms: undefined },
  executor: { repo: "UsefulSoftwareCo/executor", tag: /^executor@(2\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)$/, prereleases: true, asset: undefined, platforms: undefined },
  // Socket Firewall publishes no checksum file; GitHub's digest of each release file is what the lock holds.
  sfw: {
    repo: "SocketDev/sfw-free",
    tag: /^v(\d+\.\d+\.\d+)$/,
    prereleases: false,
    asset: () => "sfw-free-linux-x86_64",
    platforms: { "linux-x64": "sfw-free-linux-x86_64", "linux-arm64": "sfw-free-linux-arm64", "darwin-x64": "sfw-free-macos-x86_64", "darwin-arm64": "sfw-free-macos-arm64" },
  },
};

const executorImage = "usefulsoftwareco/executor-selfhost";

const Release = Schema.Struct({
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

/** GitHub's API, or the server that answers it in its place that OFFICE_GITHUB_API_URL names, such as a mirror; empty means GitHub's. */
const githubApi = Config.String("OFFICE_GITHUB_API_URL").pipe(Config.withDefault(""), Config.map((url) => (url || "https://api.github.com").replace(/\/+$/, "")));

/** A checked answer from GitHub's API, and the URL of its next page. */
type Answer<Value> = { value: Value; next: string | undefined };

/** The answer to a GET on GitHub's API without a login; undefined for a 404. */
function githubAnswer<S extends Schema.ConstraintDecoder<unknown>>({ status, body, link }: Got, schema: S, what: string): Effect.Effect<Answer<S["Type"]> | undefined, OfficeError> {
  return Effect.gen(function* () {
    if (status === 404) return undefined;

    if (status === 403 || status === 429) return yield* new OfficeError({ message: `GitHub refused the request for ${what} (HTTP ${status}, probably its rate limit for requests without a login)` });

    if (status !== 200) return yield* new OfficeError({ message: `GitHub answered HTTP ${status} for ${what}` });

    const unexpected = (reason: string) => new OfficeError({ message: `GitHub's answer for ${what} has an unexpected shape: ${reason}` });
    const json = yield* Effect.try({ try: (): unknown => JSON.parse(body), catch: (error) => unexpected(error instanceof Error ? error.message : String(error)) });
    const result = decode(schema, json, openDecodeOptions);

    if (Result.isFailure(result)) return yield* unexpected(result.failure[0] ?? "");

    return { value: result.success, next: link?.match(/<([^>]+)>;\s*rel="next"/)?.[1] };
  });
}

/**
 * A repository's newest releases, in batches of a hundred. Codex has enough assets per
 * release that GitHub times out serving a hundred at once, so fetch each batch in smaller pages.
 */
export const releases = Effect.fn("releases.releases")(function* (repo: string, pages = 1, cacheDir?: string) {
  const perPage = repo === sources.codex.repo ? 10 : 100;
  const api = yield* githubApi.pipe(Effect.orDie);

  return yield* releasePages(`${api}/repos/${repo}/releases?per_page=${perPage}`, pages * (100 / perPage), repo, cacheDir);
});

const Page = Schema.mutable(Schema.Array(Release));
const CachedPage = Schema.Struct({ etag: Schema.String, value: Page, next: Schema.optionalKey(Schema.String) });

/** A cached page; undefined when it is missing or incomplete, so the whole page is requested. */
const readPage = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  const text = yield* fs.readFileString(path).pipe(Effect.orElseSucceed(() => undefined));

  if (text === undefined) return undefined;

  try {
    const result = decode(CachedPage, JSON.parse(text), openDecodeOptions);

    return Result.isSuccess(result) ? result.success : undefined;
  } catch {
    return undefined;
  }
});

const releasePage = Effect.fnUntraced(function* (url: string, repo: string, cacheDir?: string) {
  const path = cacheDir === undefined ? undefined : join(cacheDir, `${yield* sha256Hex(new TextEncoder().encode(url))}.json`);
  const cached = path === undefined ? undefined : yield* readPage(path);
  const response = yield* getJson(url, cached ? { ...githubHeaders, "if-none-match": cached.etag } : githubHeaders);

  if (response.status === 304 && cached) return { value: cached.value, next: cached.next } satisfies Answer<Release[]>;

  const answer = yield* githubAnswer(response, Page, `${repo}'s releases`);

  if (answer === undefined) return yield* new OfficeError({ message: `GitHub has no repository ${repo}` });

  const { etag } = response;

  // Cache writes are optional; the release lookup succeeded.
  if (path !== undefined && etag) yield* Effect.try(() => atomicWrite(path, JSON.stringify({ ...answer, etag }))).pipe(Effect.ignore);

  return answer;
});

/** Up to `pages` pages of a release list, starting at `url` and following each page's next link. */
export const releasePages = Effect.fn("releases.releasePages")(function* (url: string, pages: number, repo: string, cacheDir?: string) {
  const found: Release[] = [];
  let next: string | undefined = url;

  for (let page = 0; page < pages && next !== undefined; page++) {
    const answer: Answer<Release[]> = yield* releasePage(next, repo, cacheDir);

    found.push(...answer.value);
    next = answer.next;
  }

  return found;
});

/** The release of `repo` tagged `tag`, or undefined when there is none. */
export const releaseByTag = Effect.fn("releases.releaseByTag")(function* (repo: string, tag: string) {
  const api = yield* githubApi.pipe(Effect.orDie);
  const response = yield* getJson(`${api}/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`, githubHeaders);

  return (yield* githubAnswer(response, Release, `${repo}'s release ${tag}`))?.value;
});

/** A duration such as 36h, 1d or 2w in milliseconds. */
export function ageMs(age: string): number {
  const units = { h: 3_600_000, d: 86_400_000, w: 604_800_000 };
  const unit = age.at(-1);

  return Number(age.slice(0, -1)) * (unit === "h" ? units.h : unit === "w" ? units.w : units.d);
}

export type Candidate = { version: string; published: string; release: Release };

export type Lookup = {
  /** The highest version at least `age` old, or undefined when none is. */
  chosen: Candidate | undefined;
  /** Versions of the line too new for `age`. */
  tooNew: string[];
  /** Tags of other lines the filter left out. */
  ignored: string[];
};

/** The highest release of `tool`'s line that is at least `age` old. */
export const newestRelease = Effect.fn("releases.newestRelease")(function* (tool: PinnedTool, age: string, now = new Date(), cacheDir?: string) {
  return selectToolRelease(tool, yield* releases(sources[tool].repo, 1, cacheDir), age, now);
});

export function selectToolRelease(tool: PinnedTool, listed: Release[], age: string, now = new Date()): Lookup {
  const source = sources[tool];
  const cutoff = now.getTime() - ageMs(age);
  const candidates: Candidate[] = [];
  const tooNew: string[] = [];
  const ignored: string[] = [];

  for (const release of listed) {
    const version = source.tag.exec(release.tag_name)?.[1];
    const published = Date.parse(release.published_at ?? "");

    if (version === undefined || release.draft || !Number.isFinite(published) || (release.prerelease && !source.prereleases)) {
      ignored.push(release.tag_name);
      continue;
    }

    if (published > cutoff) tooNew.push(version);
    else candidates.push({ version, published: new Date(published).toISOString(), release });
  }

  candidates.sort((left, right) => compareVersions(right.version, left.version));

  return { chosen: candidates[0], tooNew, ignored };
}

const TokenAnswer = Schema.Struct({ token: Schema.String });

/** The digest of a version of Executor's image, or undefined when the registry has no such tag. */
const imageDigest = Effect.fnUntraced(function* (version: string) {
  const token = yield* getJson(`https://ghcr.io/token?scope=repository:${executorImage}:pull`, {});

  if (token.status !== 200) return yield* new OfficeError({ message: `ghcr.io refused an anonymous token (HTTP ${token.status})` });

  const parsed = yield* Effect.try({ try: () => decode(TokenAnswer, JSON.parse(token.body), openDecodeOptions), catch: () => undefined }).pipe(Effect.orElseSucceed(() => undefined));

  if (parsed === undefined || Result.isFailure(parsed)) return yield* new OfficeError({ message: "ghcr.io's token answer has an unexpected shape" });

  const response = yield* send(HttpClientRequest.head(`https://ghcr.io/v2/${executorImage}/manifests/${version}`, {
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

  if (response.status === 404) return undefined;

  if (response.status < 200 || response.status >= 300) return yield* new OfficeError({ message: `ghcr.io answered HTTP ${response.status} for ${executorImage}:${version}` });

  return response.digest;
});

/**
 * The pin for a version: the digest GitHub reports for the release file the image downloads, or
 * Executor's image digest. Fails when the release, its file or the image doesn't exist.
 */
export const pinFor = Effect.fn("releases.pinFor")(function* (tool: PinnedTool, version: string, release?: Release) {
  const source = sources[tool];

  if (source.asset === undefined) {
    const digest = yield* imageDigest(version);

    if (digest === undefined) return yield* new OfficeError({ message: `${executorImage}:${version} doesn't exist on ghcr.io` });

    return { version, digest } satisfies Pin;
  }

  const found = release ?? (yield* releases(source.repo)).find((entry) => source.tag.exec(entry.tag_name)?.[1] === version);

  if (found === undefined) return yield* new OfficeError({ message: `${source.repo} has no release ${version} among its newest hundred` });

  const { platforms } = source;
  const names = [source.asset(version), ...(platforms === undefined ? [] : [platforms["linux-x64"], platforms["linux-arm64"], platforms["darwin-x64"], platforms["darwin-arm64"]])];
  const digests = new Map(names.map((name) => [name, found.assets.find((entry) => entry.name === name && entry.state === "uploaded")?.digest ?? undefined]));
  const missing = names.find((name) => digests.get(name) === undefined);

  if (missing !== undefined) return yield* new OfficeError({ message: `${source.repo} ${version} has no uploaded ${missing} with a digest` });

  const digestOf = (name: string) => digests.get(name) ?? "";
  const digest = digestOf(source.asset(version));

  if (platforms === undefined) return { version, digest } satisfies Pin;

  return {
    version,
    digest,
    platforms: { "linux-x64": digestOf(platforms["linux-x64"]), "linux-arm64": digestOf(platforms["linux-arm64"]), "darwin-x64": digestOf(platforms["darwin-x64"]), "darwin-arm64": digestOf(platforms["darwin-arm64"]) },
  } satisfies Pin;
});

/** The download URL of a pinned tool's release file for a platform, which its lock entry's `platforms` verifies; undefined for a tool office installs on no host. */
export function platformAsset(tool: PinnedTool, version: string, platform: HostPlatform): string | undefined {
  const name = sources[tool].platforms?.[platform];

  return name === undefined ? undefined : `https://github.com/${sources[tool].repo}/releases/download/v${version}/${name}`;
}
