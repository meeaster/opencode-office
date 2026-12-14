// The launcher's tools: mise and Socket Firewall, which office fetches itself, verified, then pnpm
// from the office's machine.mise.toml, which mise fetches behind Socket Firewall.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ConfigProvider, Effect, Layer } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import { expectOfficeError, failureOf, run } from "../../../../test/support/effect.ts";
import { fakeGitHubReleases, githubRelease } from "../../../../test/support/github-releases.ts";
import { fakeMise } from "../../../../test/support/mise.ts";
import { sha256 } from "../../../lib/hash.ts";
import { behindSfwVariable } from "../../../lib/env.ts";
import { defaultPins, writeLock } from "../../../versions.ts";
import { bootstrapTools } from "../bootstrap.ts";
import { miseAsset } from "../mise-bootstrap.ts";
import { platformAsset } from "../releases.ts";
import { hostPlatform } from "../runtime-pins.ts";

const supported = hostPlatform() !== undefined;
const miseBytes = (version: string) => `fixture mise ${version}`;
const sfwBytes = (version: string) => `#!/bin/sh\necho "Socket Firewall Free, version ${version}"\n`;
let home: string;
let root: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "office-bootstrap-"));
  root = join(home, "studio");
  mkdirSync(root);
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const machine = (text: string) => writeFileSync(join(root, "machine.mise.toml"), text);
const managed = () => join(home, "data/office/host-tools/bin/mise");
const sfw = () => join(home, "data/office/host-tools/bin/sfw");
const pnpmPath = (release: string) => join(home, "installs/pnpm", release, "pnpm");

/** A pin whose digest, on every platform, is that of `bytes`. */
function pinOf(version: string, bytes: string) {
  const digest = `sha256:${sha256(bytes)}`;

  return { version, digest, platforms: { "linux-x64": digest, "linux-arm64": digest, "darwin-x64": digest, "darwin-arm64": digest } };
}

/**
 * A machine whose downloads answer the fixture's mise and sfw at `versions`, and whose mise, once
 * there, installs pnpm where `pnpmPath` says. `events` lists downloads and mise installs in order.
 */
function host({ mise = false, sfwInstalled = false, path = "/usr/bin:/bin", versions = defaultPins } = {}) {
  const events: Array<string> = [];
  const put = (file: string, text: string) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text, { mode: 0o755 });
  };
  if (mise) {
    put(managed(), miseBytes(versions.mise.version));
  }
  if (sfwInstalled) {
    put(sfw(), sfwBytes(versions.sfw.version));
  }
  const installed: Record<string, Record<string, Record<string, string>>> = {};
  const fake = fakeMise({ installed }, {
    executable: Effect.sync(() => (existsSync(managed()) ? managed() : undefined)),
    version: path => Effect.sync(() => readFileSync(path, "utf8").replace("fixture mise ", "")),
    installHost: (program, specs) => Effect.sync(() => {
      for (const spec of specs) {
        const release = spec.slice(spec.lastIndexOf("@") + 1);
        events.push(`install ${spec} through ${program.argv.join(" ")}`);
        put(pnpmPath(release), "#!/bin/sh\n");
        installed.pnpm = { ...installed.pnpm, [release]: { pnpm: pnpmPath(release) } };
      }
    }),
  });
  const misePublished = miseAsset(versions.mise.version);
  const github = fakeGitHubReleases({ releases: {
    "jdx/mise": [githubRelease(`v${versions.mise.version}`, "2026-11-01T00:00:00Z", { assets: { [misePublished]: `sha256:${sha256(miseBytes(versions.mise.version))}` } })],
  } });
  const http = Layer.succeed(HttpClient.HttpClient, HttpClient.make(request => Effect.sync(() => {
    events.push(`download ${request.url}`);

    return HttpClientResponse.fromWeb(request, new Response(request.url.includes("SocketDev") ? sfwBytes(versions.sfw.version) : miseBytes(versions.mise.version)));
  })));
  const tools = (installDeps: boolean) => bootstrapTools(root, installDeps).pipe(
    Effect.provide(Layer.mergeAll(fake.layer, github.layer, http)),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: { HOME: home, XDG_DATA_HOME: join(home, "data"), PATH: path } })),
  );

  return { fake, github, tools, events };
}

test.skipIf(!supported)("a new office's first install fetches verified mise, then Socket Firewall, then has mise install pnpm from machine.mise.toml behind it", async () => {
  machine('[tools]\npnpm = "12.29.0"\n');
  // office.lock's pins, which each download must match.
  const pins = { executor: defaultPins.executor, mise: pinOf("2026.11.7", miseBytes("2026.11.7")), sfw: pinOf("1.16.0", sfwBytes("1.16.0")) };
  await run(writeLock(root, pins));
  const f = host({ versions: pins });

  // Without consent, nothing is fetched.
  expectOfficeError(await failureOf(f.tools(false)), `mise and Socket Firewall aren't installed; rerun with --install-deps to install verified mise 2026.11.7 and Socket Firewall 1.16.0 in ${dirname(managed())}`);
  expect(f.events).toEqual([]);

  const tools = await run(f.tools(true));

  expect(f.events).toEqual([
    `download https://example.invalid/v2026.11.7/${miseAsset("2026.11.7")}`,
    expect.stringMatching(/^download https:\/\/github\.com\/SocketDev\/sfw-free\/releases\/download\/v1\.16\.0\/sfw-free-/),
    `install pnpm@12.29.0 through ${sfw()} ${managed()}`,
  ]);
  expect(f.fake.asked("installHost")[0].args[0]).toEqual({ argv: [sfw(), managed()], env: { [behindSfwVariable]: "1" } });
  expect(readFileSync(sfw(), "utf8")).toBe(sfwBytes("1.16.0"));
  expect(tools).toEqual({ sfw: sfw(), pnpm: pnpmPath("12.29.0") });

  // Once there, neither is fetched again.
  f.events.length = 0;
  expect(await run(f.tools(false))).toEqual(tools);
  expect(f.events).toEqual([]);
});

test.skipIf(!supported)("before office pin, the launcher fetches its own pins, and an sfw that doesn't match stops before pnpm", async () => {
  machine('[tools]\npnpm = "12.29.0"\n');
  // Without office.lock, mise comes first, at the launcher's pin.
  const first = host();
  await failureOf(first.tools(true));
  expect(first.github.asked).toEqual([`release jdx/mise v${defaultPins.mise.version}`]);

  // With mise there, sfw at the launcher's pin, which the fixture's bytes don't match.
  const f = host({ mise: true });

  expectOfficeError(await failureOf(f.tools(true)), `sfw ${defaultPins.sfw.version} for ${hostPlatform()} doesn't match the SHA-256 the office pins for it; nothing was installed`);
  expect(f.events).toEqual([`download ${platformAsset("sfw", defaultPins.sfw.version, hostPlatform() ?? "linux-x64")}`]);
  expect(f.fake.asked("installHost")).toEqual([]);
  expect(existsSync(sfw())).toBe(false);
});

test("a bumped pnpm line is simply used, and what is installed already isn't installed again", async () => {
  machine('[tools]\npnpm = "12.29.0"\n');
  const f = host({ mise: true, sfwInstalled: true });
  await run(f.tools(false));
  machine('[tools]\npnpm = { version = "12.30.0" }\n');

  expect(await run(f.tools(false))).toEqual({ sfw: sfw(), pnpm: pnpmPath("12.30.0") });
  expect(f.events).toEqual([`install pnpm@12.29.0 through ${sfw()} ${managed()}`, `install pnpm@12.30.0 through ${sfw()} ${managed()}`]);
  expect(f.github.asked).toEqual([]);
});

const pnpmLine = 'add pnpm = "<version>" under [tools] in machine.mise.toml';

test("a missing or inexact pnpm line fails with one plain error naming the file and the line, before anything runs", async () => {
  const f = host();
  const cases: Array<[string | undefined, string]> = [
    [undefined, `machine.mise.toml has no pnpm line, which the launcher installs the office with; ${pnpmLine}`],
    ['[tools]\n"github:SocketDev/sfw-free" = "1.16.1"\n', `machine.mise.toml has no pnpm line, which the launcher installs the office with; ${pnpmLine}`],
    ['[tools]\npnpm = "latest"\n', `machine.mise.toml gives pnpm "latest", not one exact version, which the launcher installs the office with; ${pnpmLine}`],
    ['[tools]\npnpm = "12"\n', `machine.mise.toml gives pnpm "12", not one exact version, which the launcher installs the office with; ${pnpmLine}`],
    ['[tools]\npnpm = ["12.29.0", "12.28.0"]\n', `machine.mise.toml gives pnpm ["12.29.0","12.28.0"], not one exact version, which the launcher installs the office with; ${pnpmLine}`],
  ];
  for (const [text, message] of cases) {
    if (text !== undefined) {
      machine(text);
    }
    expect((await failureOf(f.tools(true))).message).toBe(message);
  }
  expect(f.fake.calls).toEqual([]);
  expect(f.events).toEqual([]);
});

test("a mise in the project, or under a node_modules, is refused before anything runs it", async () => {
  machine('[tools]\npnpm = "12.29.0"\n');
  for (const folder of [join(root, "bin"), join(home, "elsewhere/node_modules/.bin")]) {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "mise"), "#!/bin/sh\necho ran >> \"$0.ran\"\n", { mode: 0o755 });
    const f = host({ path: `${folder}:/usr/bin:/bin` });

    expect((await failureOf(f.tools(true))).message).toBe(`Refusing project-local mise: ${join(folder, "mise")}`);
    expect(f.fake.calls).toEqual([]);
    expect(existsSync(join(folder, "mise.ran"))).toBe(false);
  }
});