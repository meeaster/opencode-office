// The live GitHubReleases layer against a local server standing in for GitHub's API, which
// OFFICE_GITHUB_API_URL points it at: the requests it sends, paging, the ETag cache and how it
// words what GitHub refuses. Executor's registry is ghcr.io itself and has no stand-in here.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ConfigProvider, Effect, Layer } from "effect";

import type { OfficeError } from "../../../office.ts";
import { GitHubReleases } from "../github-releases.ts";
import type { Release } from "../github-releases.ts";
import { githubRelease } from "../../../../test/support/github-releases.ts";
import { failureOf, run } from "../../../../test/support/effect.ts";

const servers: Array<{ stop: (force: boolean) => void }> = [];
let dir = "";

afterEach(() => {
  for (const server of servers.splice(0)) {
    server.stop(true);
  }

  if (dir !== "") {
    rmSync(dir, { recursive: true, force: true });
  }
  dir = "";
});

/** A local GitHub answering `fetch`, and the requests it got. */
function github(fetch: (request: Request) => Response) {
  const requests: Array<{ url: URL; headers: Record<string, string> }> = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => {
    requests.push({ url: new URL(request.url), headers: Object.fromEntries(request.headers) });

    return fetch(request);
  } });

  servers.push(server);

  return { url: server.url.href, requests };
}

/** `use` of the live layer, built against the GitHub at `api`; fresh, since `run` has built one already. */
function live<A, E>(api: string, use: (github: GitHubReleases["Service"]) => Effect.Effect<A, E>) {
  return GitHubReleases.use(use).pipe(Effect.provide(Layer.fresh(GitHubReleases.layer)), Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: { OFFICE_GITHUB_API_URL: api } })));
}

const tags = (listed: ReadonlyArray<Release>) => listed.map((release) => release.tag_name);

test("lists a repository's releases without a login and follows next links for as many pages as asked", async () => {
  const api = github((request) => {
    const page = new URL(request.url).searchParams.get("page") ?? "1";
    const headers = page === "1" ? { link: `<${new URL("?page=2", request.url)}>; rel="next"` } : undefined;

    return Response.json([githubRelease(page === "1" ? "v2.0.0" : "v1.0.0", "2026-11-01T00:00:00Z")], { headers });
  });

  expect(tags(await run(live(api.url, (github) => github.releases("test/office", { pages: 10 }))))).toEqual(["v2.0.0", "v1.0.0"]);
  expect(tags(await run(live(api.url, (github) => github.releases("test/office"))))).toEqual(["v2.0.0"]);

  const [first] = api.requests;

  expect(`${first?.url.pathname}${first?.url.search}`).toBe("/repos/test/office/releases?per_page=100");
  expect(first?.headers).toMatchObject({ accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "office" });
  expect(first?.headers.authorization).toBeUndefined();
});

test("revalidates every cached release page and still finds a changed release behind an unchanged first page", async () => {
  let later = "v1.0.0";
  let unavailable = false;
  const responses: Array<number> = [];

  const api = github((request) => {
    const first = new URL(request.url).pathname === "/repos/test/office/releases";
    const tag = first ? "v3.0.0" : later;
    const etag = `"${tag}"`;
    const status = unavailable ? 504 : request.headers.get("if-none-match") === etag ? 304 : 200;

    responses.push(status);

    if (status !== 200) {
      return new Response(null, { status });
    }

    const headers = new Headers({ etag });

    if (first) {
      headers.set("link", `<${new URL("/second", request.url)}>; rel="next"`);
    }

    return Response.json([githubRelease(tag, "2026-11-01T00:00:00Z")], { headers });
  });

  dir = mkdtempSync(join(tmpdir(), "office-release-pages-"));

  const listed = () => live(api.url, (github) => github.releases("test/office", { pages: 2, cache: dir }));

  expect(tags(await run(listed()))).toEqual(["v3.0.0", "v1.0.0"]);
  later = "v2.0.0";
  expect(tags(await run(listed()))).toEqual(["v3.0.0", "v2.0.0"]);
  expect(tags(await run(listed()))).toEqual(["v3.0.0", "v2.0.0"]);
  unavailable = true;
  expect(await failureOf(listed())).toMatchObject({ _tag: "OfficeError", message: "GitHub answered HTTP 504 for test/office's releases" });
  expect(responses).toEqual([200, 200, 304, 200, 304, 304, 504]);
});

test("reads one release by its tag, and none for a tag GitHub doesn't have", async () => {
  const api = github((request) => {
    const path = new URL(request.url).pathname;

    return path === "/repos/test/office/releases/tags/0.1.0%2Bbuild" ? Response.json(githubRelease("0.1.0+build", "2026-11-01T00:00:00Z", { assets: { SHA256SUMS: null } })) : new Response("Not Found", { status: 404 });
  });

  expect((await run(live(api.url, (github) => github.release("test/office", "0.1.0+build"))))?.assets.map((asset) => asset.name)).toEqual(["SHA256SUMS"]);
  expect(await run(live(api.url, (github) => github.release("test/office", "0.2.0")))).toBeUndefined();
});

test("words a rate limit, a missing repository, an unexpected answer and an unreachable GitHub as one line each", async () => {
  let status = 403;
  let body = "[]";
  const api = github(() => new Response(body, { status }));
  const failure = (use: (github: GitHubReleases["Service"]) => Effect.Effect<unknown, OfficeError>) => failureOf(live(api.url, use));

  expect(await failure((github) => github.releases("test/office"))).toMatchObject({ message: "GitHub refused the request for test/office's releases (HTTP 403, probably its rate limit for requests without a login)" });
  status = 429;
  expect(await failure((github) => github.release("test/office", "v1.0.0"))).toMatchObject({ message: "GitHub refused the request for test/office's release v1.0.0 (HTTP 429, probably its rate limit for requests without a login)" });
  status = 404;
  expect(await failure((github) => github.releases("test/office"))).toMatchObject({ message: "GitHub has no repository test/office" });
  status = 200;
  body = '[{"tag_name": 1}]';
  expect((await failure((github) => github.releases("test/office"))).message).toStartWith("GitHub's answer for test/office's releases has an unexpected shape: ");

  const closed = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const url = closed.url.href;

  await closed.stop(true);
  expect((await failureOf(live(url, (github) => github.releases("test/office")))).message).toStartWith(`couldn't reach ${closed.url.host}: `);
});
