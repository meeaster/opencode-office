import { expect, test } from "bun:test";

import { Effect } from "effect";

import { OfficeError } from "../../../office.ts";
import { atTime, failureOf, run } from "../../../../test/support/effect.ts";
import { fakeGitHubReleases, githubRelease } from "../../../../test/support/github-releases.ts";
import type { Release } from "../github-releases.ts";
import { newestRelease, pinFor, selectToolRelease } from "../releases.ts";

function release(tag: string, published: string, names: Array<string>): Release {
  return {
    tag_name: tag,
    target_commitish: "main",
    prerelease: false,
    draft: false,
    published_at: published,
    assets: names.map((name, index) => ({ name, state: "uploaded", digest: `sha256:${String(index).repeat(64)}`, browser_download_url: `https://example.invalid/${name}` })),
  };
}

const sfwAssets = ["sfw-free-linux-x86_64", "sfw-free-linux-arm64", "sfw-free-macos-x86_64", "sfw-free-macos-arm64", "sfw-free-windows-x86_64.exe"];

test("sfw's release lookup takes the newest v-tag old enough, and its pin holds each platform's digest", async () => {
  const listed = [release("v1.17.0", "2026-11-16T00:00:00Z", sfwAssets), release("v1.16.0", "2026-11-01T00:00:00Z", sfwAssets), release("nightly", "2026-11-02T00:00:00Z", sfwAssets)];
  const { chosen, tooNew, ignored } = selectToolRelease("sfw", listed, "3d", Date.parse("2026-11-17T00:00:00Z"));

  expect(chosen?.version).toBe("1.16.0");
  expect(tooNew).toEqual(["1.17.0"]);
  expect(ignored).toEqual(["nightly"]);

  const pin = await run(pinFor("sfw", "1.16.0", chosen?.release));

  expect(pin).toEqual({
    version: "1.16.0",
    digest: `sha256:${"0".repeat(64)}`,
    platforms: { "linux-x64": `sha256:${"0".repeat(64)}`, "linux-arm64": `sha256:${"1".repeat(64)}`, "darwin-x64": `sha256:${"2".repeat(64)}`, "darwin-arm64": `sha256:${"3".repeat(64)}` },
  });

  expect(await failureOf(pinFor("sfw", "1.16.0", release("v1.16.0", "2026-11-01T00:00:00Z", sfwAssets.slice(0, 3))))).toEqual(new OfficeError({ message: "SocketDev/sfw-free 1.16.0 has no uploaded sfw-free-macos-arm64 with a digest" }));
});

const digest = (n: number) => `sha256:${String(n).repeat(64)}`;

test("the newest release is chosen at the time the clock reads, from the tool's own repository", async () => {
  const github = fakeGitHubReleases({ releases: { "jdx/mise": [
    githubRelease("v2026.11.20", "2026-11-19T00:00:00Z"),
    githubRelease("v2026.11.12", "2026-11-12T00:00:00Z"),
    githubRelease("v2026.11.7", "2026-11-07T00:00:00Z"),
  ] } });
  const newest = (time: string) => run(atTime(Date.parse(time), newestRelease("mise", "3d")).pipe(Effect.provide(github.layer)));

  expect((await newest("2026-11-20T00:00:00Z")).chosen?.version).toBe("2026.11.12");
  expect((await newest("2026-11-22T00:00:00Z")).chosen?.version).toBe("2026.11.20");
  expect((await newest("2026-11-10T00:00:00Z")).tooNew).toEqual(["2026.11.20", "2026.11.12"]);
  expect(github.asked).toEqual(["releases jdx/mise", "releases jdx/mise", "releases jdx/mise"]);
});

test("a pin without the release in hand finds it among the newest releases; Executor's is its image's digest", async () => {
  const github = fakeGitHubReleases({
    releases: { "jdx/mise": [githubRelease("v2026.11.12", "2026-11-12T00:00:00Z", { assets: { "mise-v2026.11.12-linux-x64": digest(4) } })] },
    images: { "usefulsoftwareco/executor-selfhost:2.0.0-beta.50": digest(5) },
  });
  const pin = (...args: Parameters<typeof pinFor>) => pinFor(...args).pipe(Effect.provide(github.layer));

  expect(await run(pin("mise", "2026.11.12"))).toEqual({ version: "2026.11.12", digest: digest(4) });
  expect(await run(pin("executor", "2.0.0-beta.50"))).toEqual({ version: "2.0.0-beta.50", digest: digest(5) });
  expect(await failureOf(pin("mise", "2026.11.9"))).toMatchObject({ message: "jdx/mise has no release 2026.11.9 among its newest hundred" });
  expect(await failureOf(pin("executor", "2.0.0-beta.51"))).toMatchObject({ message: "usefulsoftwareco/executor-selfhost:2.0.0-beta.51 doesn't exist on ghcr.io" });
  expect(github.asked).toEqual(["releases jdx/mise", "image usefulsoftwareco/executor-selfhost:2.0.0-beta.50", "releases jdx/mise", "image usefulsoftwareco/executor-selfhost:2.0.0-beta.51"]);
});
