// What `office pin` and upgrade-tools do with the runtimes' releases GitHub and Executor's registry
// list, held in memory, at a time the test clock gives.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { requireRuntimePins, runtimeBinding, runtimeOffice } from "../../../src/runtime-policy.ts";

import { versionChecks } from "../../../src/commands/check/repository.ts";
import { misePin } from "../../../src/features/tools/registry.ts";
import { pin } from "../../../src/commands/pin.ts";
import { upgradeTools, upgradeVersions } from "../../../src/commands/upgrade.ts";
import { silentStage } from "../../../src/report/index.ts";
import { defaultPins, readLock } from "../../../src/versions.ts";
import { atTime, failureOf, run } from "../../support/effect.ts";
import { fakeGitHubReleases, githubRelease } from "../../support/github-releases.ts";
import { git } from "../../support/git.ts";
import { fakeMise } from "../../support/mise.ts";
import { fixtureOffice } from "../../support/office.ts";

const executorImage = "usefulsoftwareco/executor-selfhost";
const executor = { version: "2.0.0-beta.50" };
const pins = { executor, mise: { version: "2026.11.7" } };
const digest = (n: number) => `sha256:${String(n).repeat(64)}`;
let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "office-runtime-pins-"));
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("pin looks up only a version that is neither held nor the default, and fails for one the registry lacks", async () => {
  const github = fakeGitHubReleases({ images: { [`${executorImage}:2.0.0-beta.50`]: digest(5) } });

  const office = await fixtureOffice(dir, { tools: pins });
  expect(await run(pin(office).pipe(Effect.provide(github.layer)))).toEqual([
    `pinned executor (none) → 2.0.0-beta.50 ${digest(5)}`,
    `pinned mise (none) → 2026.11.7 ${defaultPins.mise.digest}`,
    `pinned sfw (none) → ${defaultPins.sfw.version} ${defaultPins.sfw.digest}`,
  ]);
  expect(github.asked).toEqual([`image ${executorImage}:2.0.0-beta.50`]);
  expect(await run(pin(office).pipe(Effect.provide(github.layer)))).toEqual(["office.lock already matches the runtime policies"]);
  expect(github.asked).toHaveLength(1);

  const missing = await fixtureOffice(dir, { tools: { executor: { version: "2.0.0-beta.51" } } });
  expect(await failureOf(pin(missing).pipe(Effect.provide(github.layer)))).toMatchObject({ message: `${executorImage}:2.0.0-beta.51 doesn't exist on ghcr.io` });
});

test("only tracked releases advance, preserving the binding and owner source even if a different lookup fails", async () => {
  const owner = "export default broken() // unrelated work in progress";
  writeFileSync(join(dir, "office.ts"), owner);
  const github = fakeGitHubReleases({
    images: { [`${executorImage}:2.0.0-beta.50`]: digest(5) },
    releases: {
      "jdx/mise": [
        githubRelease("v2026.11.20", "2026-11-19T00:00:00Z", { assets: { "mise-v2026.11.20-linux-x64": digest(1) } }),
        githubRelease("v2026.11.12", "2026-11-12T00:00:00Z", { assets: { "mise-v2026.11.12-linux-x64": digest(2) } }),
      ],
      "UsefulSoftwareCo/executor": [githubRelease("executor@2.0.0-beta.50", "2026-11-01T00:00:00Z", { prerelease: true })],
    },
    failing: { "SocketDev/sfw-free": "rate limited" },
  });
  const office = await fixtureOffice(dir, { tools: { executor } });

  await run(pin(office).pipe(Effect.provide(github.layer)));

  const bump = await run(atTime(Date.parse("2026-11-20T00:00:00Z"), upgradeVersions(office, silentStage)).pipe(Effect.provide(github.layer)));

  expect(bump).toEqual({
    moves: [{ tool: "mise", from: "2026.11.7", to: "2026.11.12" }],
    failures: ["sfw: skipped, its release lookup failed (GitHub refused the request for SocketDev/sfw-free's releases (HTTP 403, probably its rate limit for requests without a login))"],
    changed: ["office.lock"],
  });
  expect(readFileSync(join(dir, "office.ts"), "utf8")).toBe(owner);
  expect((await run(readLock(dir)))?.mise).toEqual({ version: "2026.11.12", digest: digest(2), policy: runtimeBinding(office, "mise") });
  expect(github.asked.toSorted()).toEqual([`image ${executorImage}:2.0.0-beta.50`, "releases SocketDev/sfw-free", "releases jdx/mise"]);
});

test("first pin uses tested releases, an age change rebinds without moving, and an applied job skips rebound policies", async () => {
  const github = fakeGitHubReleases({
    releases: {
      "jdx/mise": [githubRelease("v2026.11.12", "2026-11-12T00:00:00Z", { assets: { "mise-v2026.11.12-linux-x64": digest(2) } })],
    },
  });
  const office = await fixtureOffice(dir, { tools: pins });
  const policies = office.tools.runtimes;
  policies.executor.version = defaultPins.executor.version;
  policies.sfw.version = defaultPins.sfw.version;
  policies.mise = { version: undefined, minimumReleaseAge: "1w" };

  expect((await failureOf(requireRuntimePins(office))).message).toContain("run office pin");
  await run(pin(office).pipe(Effect.provide(github.layer)));
  expect(github.asked).toEqual([]);
  const first = await run(requireRuntimePins(office));

  expect(first.sfw.platforms).toEqual(defaultPins.sfw.platforms);
  expect(first.mise.version).toBe(defaultPins.mise.version);
  const applied = structuredClone(office);
  policies.mise.minimumReleaseAge = "168h";
  expect(await run(requireRuntimePins(office))).toEqual(first);

  const now = Date.parse("2026-11-20T00:00:00Z");
  await run(atTime(now, upgradeVersions(applied, silentStage, true)).pipe(Effect.provide(github.layer)));
  const moved = await run(runtimeOffice(office));
  expect((await run(misePin(moved))).version).toBe("2026.11.12");
  expect((await run(misePin(office))).version).toBe("2026.11.12");
  expect(moved.tools.runtimes.mise.version).toBeUndefined();
  const lines: Array<string> = [];
  const check = () => run(versionChecks(moved, (ok, name, detail) => Effect.sync(() => { lines.push(`${ok} ${name}: ${detail}`); })));
  await check();
  expect(lines[0]).toContain("mise 2026.11.12 (track release, 168h)");
  expect(policies.mise.version).toBeUndefined();
  expect(github.asked).toEqual(["releases jdx/mise"]);

  policies.mise.minimumReleaseAge = "5d";
  expect((await failureOf(requireRuntimePins(office))).message).toContain("mise; run office pin");
  await run(pin(office).pipe(Effect.provide(github.layer)));
  const rebound = await run(requireRuntimePins(office));
  expect(rebound.mise.version).toBe("2026.11.12");
  expect(rebound.mise.policy).not.toBe(first.mise.policy);
  expect(rebound.executor).toEqual(first.executor);
  await run(versionChecks(applied, (ok, name, detail) => Effect.sync(() => { lines.push(`${ok} ${name}: ${detail}`); })));
  expect(lines.at(-1)).toContain("false versions: office.lock has no matching resolution for mise; run office pin");
  const warnings: Array<string> = [];
  const stage = { ...silentStage, warn: (line: string) => Effect.sync(() => void warnings.push(line)) };

  await run(upgradeVersions(applied, stage, true).pipe(Effect.provide(github.layer)));
  expect(warnings.join("\n")).toContain("Skipped mise");
  expect(github.asked).toEqual(["releases jdx/mise"]);
  expect(await run(requireRuntimePins(office))).toEqual(rebound);
});

test("bad release checksums never reach the lock; a changed SFW enabled policy also needs pin", async () => {
  const office = await fixtureOffice(dir, { tools: pins });
  const github = fakeGitHubReleases({ images: { [`${executorImage}:2.0.0-beta.50`]: "sha256:bad" } });

  expect((await failureOf(pin(office).pipe(Effect.provide(github.layer)))).message).toContain("invalid release digests");
  expect(await run(readLock(dir))).toBeUndefined();
  office.tools.runtimes.executor.version = defaultPins.executor.version;
  await run(pin(office).pipe(Effect.provide(github.layer)));
  office.tools.socketFirewall = false;
  expect((await failureOf(requireRuntimePins(office))).message).toContain("sfw; run office pin");
});

test("applied maintenance commits a tracked move despite broken intent and independently dirty native groups", async () => {
  const office = await fixtureOffice(dir, { tools: pins });
  const github = fakeGitHubReleases({
    releases: {
      "jdx/mise": [githubRelease("v2026.11.12", "2026-11-12T00:00:00Z", { assets: { "mise-v2026.11.12-linux-x64": digest(2) } })],
    },
  });
  office.tools.runtimes.executor.version = defaultPins.executor.version;
  office.tools.runtimes.sfw.version = defaultPins.sfw.version;
  office.tools.runtimes.mise.version = undefined;
  await run(pin(office).pipe(Effect.provide(github.layer)));
  const write = (file: string, text: string) => writeFileSync(join(dir, file), text);
  write("office.ts", "export default {}");
  write("mise.toml", '[tools]\njq = "1.7.1"\n');
  write("mise.lock", "original");
  write("machine.mise.toml", "[tools]\n");
  git(["init", "-q"], dir);
  git(["add", "."], dir);
  git(["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-qm", "baseline"], dir);
  write("office.ts", "throw new Error('broken unsynced intent')");
  write("mise.lock", "staged");
  git(["add", "mise.lock"], dir);
  write("machine.mise.toml", "# unsaved work\n");
  const warnings: Array<string> = [];
  const stage = { ...silentStage, warn: (line: string) => Effect.sync(() => void warnings.push(line)) };
  const job = upgradeTools(office, stage, { commit: true, applied: true, packages: [] });
  await run(atTime(Date.parse("2026-11-20T00:00:00Z"), job).pipe(Effect.provide([github.layer, fakeMise().layer])));
  expect(warnings.join("\n")).toContain("Skipped mise.toml and mise.lock");
  expect(warnings.join("\n")).toContain("Skipped machine.mise.toml");
  expect(git(["diff", "--name-only", "HEAD^", "HEAD"], dir)).toBe("office.lock");
  expect(git(["diff", "--cached", "--name-only"], dir)).toBe("mise.lock");
  expect((await run(requireRuntimePins(office))).mise.version).toBe("2026.11.12");
});