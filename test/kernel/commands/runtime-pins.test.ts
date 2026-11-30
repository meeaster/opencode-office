// What `office pin` and upgrade-tools do with the runtimes' releases GitHub and Executor's registry
// list, held in memory, at a time the test clock gives.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";

import { pin } from "../../../src/commands/pin.ts";
import { upgradeVersions } from "../../../src/commands/upgrade.ts";
import { silentStage } from "../../../src/report/index.ts";
import { defaultPins, readLock } from "../../../src/versions.ts";
import { atTime, failureOf, run } from "../../support/effect.ts";
import { fakeGitHubReleases, githubRelease } from "../../support/github-releases.ts";
import { readOffice } from "../../support/office.ts";

const executorImage = "usefulsoftwareco/executor-selfhost";
const digest = (n: number) => `sha256:${String(n).repeat(64)}`;
let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "office-runtime-pins-"));
  writeFileSync(join(dir, "office.yaml"), "name: t\nopencode: { mode: host, url: http://127.0.0.1:49374 }\ntools:\n  mise: 2026.11.7 # the office's mise\n  executor: 2.0.0-beta.50\n");
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("pin looks up only a version that is neither held nor the default, and fails for one the registry lacks", async () => {
  const github = fakeGitHubReleases({ images: { [`${executorImage}:2.0.0-beta.50`]: digest(5) } });

  expect(await run(pin(await readOffice(dir)).pipe(Effect.provide(github.layer)))).toEqual([
    `pinned opencode (none) → ${defaultPins.opencode.version} ${defaultPins.opencode.digest}`,
    `pinned executor (none) → 2.0.0-beta.50 ${digest(5)}`,
    `pinned mise (none) → 2026.11.7 ${defaultPins.mise.digest}`,
    `pinned sfw (none) → ${defaultPins.sfw.version} ${defaultPins.sfw.digest}`,
  ]);
  expect(github.asked).toEqual([`image ${executorImage}:2.0.0-beta.50`]);
  expect(await run(pin(await readOffice(dir)).pipe(Effect.provide(github.layer)))).toEqual(["office.lock already matches office.yaml"]);
  expect(github.asked).toHaveLength(1);

  writeFileSync(join(dir, "office.yaml"), "name: t\nopencode: { mode: host, url: http://127.0.0.1:49374 }\ntools:\n  executor: 2.0.0-beta.51\n");
  expect(await failureOf(pin(await readOffice(dir)).pipe(Effect.provide(github.layer)))).toMatchObject({ message: `${executorImage}:2.0.0-beta.51 doesn't exist on ghcr.io` });
});

test("upgrade-tools moves each runtime to the newest release old enough at the time, and skips one whose lookup fails", async () => {
  const github = fakeGitHubReleases({
    images: { [`${executorImage}:2.0.0-beta.50`]: digest(5) },
    releases: {
      "jdx/mise": [
        githubRelease("v2026.11.20", "2026-11-19T00:00:00Z", { assets: { "mise-v2026.11.20-linux-x64": digest(1) } }),
        githubRelease("v2026.11.12", "2026-11-12T00:00:00Z", { assets: { "mise-v2026.11.12-linux-x64": digest(2) } }),
      ],
      "UsefulSoftwareCo/executor": [githubRelease("executor@2.0.0-beta.50", "2026-11-01T00:00:00Z", { prerelease: true })],
      "SocketDev/sfw-free": [],
    },
    failing: { "anomalyco/opencode": "rate limited" },
  });
  const office = await readOffice(dir);

  await run(pin(office).pipe(Effect.provide(github.layer)));

  const bump = await run(atTime(Date.parse("2026-11-20T00:00:00Z"), upgradeVersions(office, silentStage)).pipe(Effect.provide(github.layer)));

  expect(bump).toEqual({
    moves: [{ tool: "mise", from: "2026.11.7", to: "2026.11.12" }],
    failures: ["opencode: skipped, its release lookup failed (GitHub refused the request for anomalyco/opencode's releases (HTTP 403, probably its rate limit for requests without a login))"],
    changed: ["office.yaml", "office.lock"],
  });
  expect(readFileSync(join(dir, "office.yaml"), "utf8")).toContain("  mise: 2026.11.12 # the office's mise\n");
  expect((await run(readLock(dir)))?.mise).toEqual({ version: "2026.11.12", digest: digest(2) });
  expect(github.asked.toSorted()).toEqual([`image ${executorImage}:2.0.0-beta.50`, "releases SocketDev/sfw-free", "releases UsefulSoftwareCo/executor", "releases anomalyco/opencode", "releases jdx/mise"]);
});
