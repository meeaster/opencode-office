// What office does with a bump of tools.mise before and after office up --upgrade applies it: the
// shared tools run the applied mise, office check reports the bump as pending, and up --upgrade's
// step installs it in host-tools, checked against office.lock, before recording it as applied. A pin
// moved back below the applied mise goes the same way. mise, GitHub and the download are in memory.
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { Effect, Layer } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { versionChecks } from "../../../commands/check/repository.ts";
import { checkLine } from "../../../commands/check/context.ts";
import { grantConsent } from "../../machine/record.ts";
import { miseAsset } from "../mise-bootstrap.ts";
import { applyMise } from "../mise/pinned.ts";
import { officeMise } from "../registry.ts";
import { hostPlatform, readApplied, writeApplied } from "../runtime-pins.ts";
import { hostToolsRoot } from "../tools-root.ts";
import { defaultPins, writeLock } from "../../../versions.ts";
import type { Office } from "../../../office.ts";
import { failureOf, run } from "../../../../test/support/effect.ts";
import { fakeGitHubReleases, githubRelease } from "../../../../test/support/github-releases.ts";
import { hostFolders } from "../../../../test/support/machine-folders.ts";
import { machineFixture } from "../../../../test/support/machine.fixture.ts";
import { fakeMise } from "../../../../test/support/mise.ts";
import { readOffice } from "../../../../test/support/office.ts";

const fixture = machineFixture({ scratchHome: true });
const applied = "2026.11.14";
const bumped = "2026.11.15";

/** mise `version`'s release file: a script echoing its version. */
const fileOf = (version: string) => `#!/bin/sh\necho ${version}\n`;
const digestOf = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
const managed = () => join(hostToolsRoot(hostFolders()), "bin/mise");

/**
 * An office whose office.yaml and office.lock pin mise `wanted` (office.lock recording `locked`),
 * and which office up last applied at `from`.
 */
async function pinnedOffice(wanted: string, from: string, locked = digestOf(fileOf(wanted))): Promise<Office> {
  const dir = fixture.office;

  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "office.yaml"), `name: t\nstate: ./state\nopencode: { mode: host, url: http://127.0.0.1:49374 }\ntools:\n  mise: { version: ${wanted}, minimum_release_age: 0d }\n`);
  await run(writeLock(dir, { ...defaultPins, mise: { version: wanted, digest: locked } }));
  const office = await readOffice(dir);

  await run(writeApplied(office, { ...defaultPins, mise: { version: from, digest: digestOf(fileOf(from)) } }));

  return office;
}

/** An office whose office.yaml and office.lock the daily job bumped to `bumped`, which office up last applied at `applied`. */
const bumpedOffice = () => pinnedOffice(bumped, applied);

/**
 * The host as office finds it: mise at `at` reporting `version` on PATH, until host-tools holds a
 * copy, which is then the host's mise, reporting the version its file echoes; GitHub publishing
 * `published` for linux-x64; downloads answering `served`, each URL recorded.
 */
function host({ version = applied, published = bumped, served = fileOf(published) } = {}) {
  const at = join(fixture.dir, "path/mise");

  mkdirSync(dirname(at), { recursive: true });
  writeFileSync(at, fileOf(version), { mode: 0o755 });
  const mise = fakeMise({ registry: {} }, {
    executable: Effect.sync(() => existsSync(managed()) ? managed() : at),
    version: path => Effect.sync(() => /^echo (\S+)$/m.exec(readFileSync(path, "utf8"))?.[1]),
  });
  const github = fakeGitHubReleases({ releases: { "jdx/mise": [githubRelease(`v${published}`, "2026-11-29T00:00:00Z", { assets: { [miseAsset(published)]: digestOf(fileOf(published)) } })] } });
  const urls: Array<string> = [];
  const http = Layer.succeed(HttpClient.HttpClient, HttpClient.make(request => Effect.sync(() => {
    urls.push(request.url);

    return HttpClientResponse.fromWeb(request, new Response(served));
  })));

  return { at, mise, github, urls, layer: Layer.mergeAll(mise.layer, github.layer, http) };
}

const bumpPin = (digest = digestOf(fileOf(bumped))) => ({ version: bumped, digest });

test("with a mise bump pending, the shared tools run the applied mise; a host mise at the bump is refused until it is applied", async () => {
  const office = await bumpedOffice();
  const before = host();

  expect(await run(officeMise(office).pipe(Effect.provide(before.layer)))).toEqual({ path: before.at, version: applied });

  const ahead = host({ version: bumped });

  expect((await failureOf(officeMise(office).pipe(Effect.provide(ahead.layer)))).message).toBe(`the shared tools run only mise ${applied}, the version office up applied for this office (office up --upgrade applies office.yaml tools.mise), but ${ahead.at} reports ${bumped}; office doesn't install, replace or repin your mise for them: install mise ${applied} on the host PATH, or office setup --install-deps installs it in the office's host-tools`);
});

test("office check reports a pending mise bump as a warning naming office up --upgrade, and nothing once it is applied", async () => {
  const office = await bumpedOffice();
  const lines: Array<string> = [];
  const report = (ok: boolean | "warn", name: string, detail: string) => Effect.sync(() => { lines.push(checkLine(ok, name, detail)); });

  await run(versionChecks(office, report));
  expect(lines.filter(line => line.startsWith("WARN"))).toEqual([`WARN pending upgrade: mise ${applied} → ${bumped}; office up --upgrade applies it`]);

  const pins = (await run(readApplied(office)))?.pins ?? defaultPins;

  await run(writeApplied(office, { ...pins, mise: bumpPin() }));
  lines.length = 0;
  await run(versionChecks(office, report));
  expect(lines.filter(line => line.startsWith("WARN"))).toEqual([]);
});

test.skipIf(hostPlatform() !== "linux-x64")("office up --upgrade installs the bumped mise in host-tools, checked against office.lock, then applies it, and the shared tools run it", async () => {
  const office = await bumpedOffice();
  const world = host();

  await run(grantConsent(office, ""));

  expect(await run(applyMise(office, applied, bumpPin()).pipe(Effect.provide(world.layer)))).toEqual([`installed mise ${bumped} in ${managed()}, checked against office.lock`]);
  expect(world.github.asked).toEqual([`release jdx/mise v${bumped}`]);
  expect(readFileSync(managed(), "utf8")).toBe(fileOf(bumped));
  expect((await run(readApplied(office)))?.pins.mise).toEqual(bumpPin());
  expect(await run(officeMise(office).pipe(Effect.provide(world.layer)))).toEqual({ path: managed(), version: bumped });

  // Applying it again changes nothing.
  expect(await run(applyMise(office, bumped, bumpPin()).pipe(Effect.provide(world.layer)))).toEqual([]);
  expect(world.urls).toHaveLength(1);
});

test.skipIf(hostPlatform() !== "linux-x64")("a release file office.lock doesn't record installs nothing, and the shared tools keep running the applied mise", async () => {
  const office = await bumpedOffice();
  const world = host({ served: `${fileOf(bumped)}# changed\n` });

  await run(grantConsent(office, ""));

  expect((await failureOf(applyMise(office, applied, bumpPin()).pipe(Effect.provide(world.layer)))).message).toBe(`${miseAsset(bumped)} doesn't match office.lock's SHA-256; nothing was installed`);
  expect(existsSync(managed())).toBe(false);
  expect((await run(readApplied(office)))?.pins.mise.version).toBe(applied);
  expect(await run(officeMise(office).pipe(Effect.provide(world.layer)))).toEqual({ path: world.at, version: applied });
});

test.skipIf(hostPlatform() !== "linux-x64")("a pin moved back below the applied mise is pending the same way, and up --upgrade installs the older one checked against office.lock, then applies it; a file office.lock doesn't record leaves the newer one applied", async () => {
  const office = await pinnedOffice(applied, bumped);
  const lowered = { version: applied, digest: digestOf(fileOf(applied)) };
  const lines: Array<string> = [];
  const report = (ok: boolean | "warn", name: string, detail: string) => Effect.sync(() => { lines.push(checkLine(ok, name, detail)); });

  await run(versionChecks(office, report));
  expect(lines.filter(line => line.startsWith("WARN"))).toEqual([`WARN pending upgrade: mise ${bumped} → ${applied}; office up --upgrade applies it`]);
  await run(grantConsent(office, ""));

  const changed = host({ version: bumped, published: applied, served: `${fileOf(applied)}# changed\n` });

  expect((await failureOf(applyMise(office, bumped, lowered).pipe(Effect.provide(changed.layer)))).message).toBe(`${miseAsset(applied)} doesn't match office.lock's SHA-256; nothing was installed`);
  expect(existsSync(managed())).toBe(false);
  expect((await run(readApplied(office)))?.pins.mise.version).toBe(bumped);
  expect(await run(officeMise(office).pipe(Effect.provide(changed.layer)))).toEqual({ path: changed.at, version: bumped });

  const world = host({ version: bumped, published: applied });

  expect(await run(applyMise(office, bumped, lowered).pipe(Effect.provide(world.layer)))).toEqual([`installed mise ${applied} in ${managed()}, checked against office.lock`]);
  expect(world.github.asked).toEqual([`release jdx/mise v${applied}`]);
  expect(readFileSync(managed(), "utf8")).toBe(fileOf(applied));
  expect((await run(readApplied(office)))?.pins.mise).toEqual(lowered);
  expect(await run(officeMise(office).pipe(Effect.provide(world.layer)))).toEqual({ path: managed(), version: applied });

  lines.length = 0;
  await run(versionChecks(office, report));
  expect(lines.filter(line => line.startsWith("WARN"))).toEqual([]);
});

test("without this machine's consent, up --upgrade downloads nothing and names the command that gives it; a host mise already at the bump is applied as it is", async () => {
  const office = await bumpedOffice();
  const world = host();

  expect((await failureOf(applyMise(office, applied, bumpPin()).pipe(Effect.provide(world.layer)))).message).toBe(`mise ${bumped} isn't installed, and office installs it in its host-tools only once you agree that it manages this machine; run office setup (unattended: office setup --manage-machine), then office up --upgrade. The shared tools keep running mise ${applied}`);
  expect(world.github.asked).toEqual([]);
  expect(world.urls).toEqual([]);
  expect((await run(readApplied(office)))?.pins.mise.version).toBe(applied);

  const ahead = host({ version: bumped });

  expect(await run(applyMise(office, applied, bumpPin()).pipe(Effect.provide(ahead.layer)))).toEqual([]);
  expect(ahead.urls).toEqual([]);
  expect((await run(readApplied(office)))?.pins.mise.version).toBe(bumped);
  expect(await run(officeMise(office).pipe(Effect.provide(ahead.layer)))).toEqual({ path: ahead.at, version: bumped });
});
