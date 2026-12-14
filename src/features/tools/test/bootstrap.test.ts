// The launcher's tools from the office's machine.mise.toml: mise, then Socket Firewall on its own,
// then pnpm behind it.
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

const version = defaultPins.mise.version;
const bytes = `fixture mise ${version}`;
const sfwLine = '"github:SocketDev/sfw-free" = { version = "1.16.1", minimum_release_age = "0d" }';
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
const link = () => join(home, "data/office/host-tools/bin/sfw");
const installPath = (tool: string, release: string, command: string) => join(home, "installs", tool, release, command);

/** A machine whose mise, once there, installs each spec where `installPath` says, as mise would. */
function host({ mise = false, path = "/usr/bin:/bin" } = {}) {
  if (mise) {
    mkdirSync(dirname(managed()), { recursive: true });
    writeFileSync(managed(), bytes);
  }
  const installed: Record<string, Record<string, Record<string, string>>> = {};
  const fake = fakeMise({ installed }, {
    executable: Effect.sync(() => {
      try {
        return readFileSync(managed(), "utf8") === bytes ? managed() : undefined;
      } catch {
        return undefined;
      }
    }),
    version: () => Effect.succeed(version),
    installHost: (_program, specs) => Effect.sync(() => {
      for (const spec of specs) {
        const at = spec.lastIndexOf("@");
        const [tool, release] = [spec.slice(0, at), spec.slice(at + 1)];
        const command = tool === "pnpm" ? "pnpm" : "sfw-free";
        const path = installPath(tool, release, command);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, "#!/bin/sh\n", { mode: 0o755 });
        installed[tool] = { ...installed[tool], [release]: { [command]: path } };
      }
    }),
  });
  const github = fakeGitHubReleases({ releases: {
    "jdx/mise": [githubRelease(`v${version}`, "2026-11-01T00:00:00Z", { assets: { [miseAsset(version)]: `sha256:${sha256(bytes)}` } })],
  } });
  const http = Layer.succeed(HttpClient.HttpClient, HttpClient.make(request => Effect.sync(() => HttpClientResponse.fromWeb(request, new Response(bytes)))));
  const tools = (installDeps: boolean) => bootstrapTools(root, installDeps).pipe(
    Effect.provide(Layer.mergeAll(fake.layer, github.layer, http)),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: { HOME: home, XDG_DATA_HOME: join(home, "data"), PATH: path } })),
  );
  const installs = () => fake.asked("installHost").map(call => call.args);

  return { fake, github, tools, installs };
}

const sfwPath = () => installPath("github:SocketDev/sfw-free", "1.16.1", "sfw-free");

test("a new office's first install gets verified mise, then sfw on its own, then pnpm behind it, from machine.mise.toml", async () => {
  machine(`[tools]\npnpm = "12.29.0"\n${sfwLine}\n`);
  // office.lock's mise, which the download must match.
  await run(writeLock(root, { executor: defaultPins.executor, mise: { version, digest: `sha256:${sha256(bytes)}` } }));
  const f = host();

  // Without consent, nothing is fetched.
  expectOfficeError(await failureOf(f.tools(false)), `mise isn't installed; rerun with --install-deps to install verified mise ${version}`);
  expect(f.github.asked).toEqual([]);

  const tools = await run(f.tools(true));

  expect(f.github.asked).toEqual([`release jdx/mise v${version}`]);
  expect(readFileSync(managed(), "utf8")).toBe(bytes);
  expect(f.installs()).toEqual([
    [{ argv: [managed()] }, ["github:SocketDev/sfw-free@1.16.1"]],
    [{ argv: [sfwPath(), managed()], env: { [behindSfwVariable]: "1" } }, ["pnpm@12.29.0"]],
  ]);
  // The machine-wide link the wrappers run is office up's, which checks the machine is this office's.
  expect(existsSync(link())).toBe(false);
  expect(tools).toEqual({ sfw: sfwPath(), pnpm: installPath("pnpm", "12.29.0", "pnpm") });
});

test("a bumped pnpm line is simply used, and what is installed already isn't installed again", async () => {
  machine(`[tools]\npnpm = "12.29.0"\n${sfwLine}\n`);
  const f = host({ mise: true });
  await run(f.tools(false));
  machine(`[tools]\npnpm = { version = "12.30.0" }\n${sfwLine}\n`);

  expect(await run(f.tools(false))).toEqual({ sfw: sfwPath(), pnpm: installPath("pnpm", "12.30.0", "pnpm") });
  expect(f.installs().map(([, specs]) => specs)).toEqual([["github:SocketDev/sfw-free@1.16.1"], ["pnpm@12.29.0"], ["pnpm@12.30.0"]]);
  expect(f.github.asked).toEqual([]);
});

const pnpmLine = 'add pnpm = "<version>" under [tools] in machine.mise.toml';
const sfwAdd = 'add "github:SocketDev/sfw-free" = "<version>" under [tools] in machine.mise.toml';

test("a missing, differently keyed or inexact pnpm or sfw line fails with one plain error naming the file and the line, before anything runs", async () => {
  const f = host();
  const cases: Array<[string | undefined, string]> = [
    [undefined, `machine.mise.toml has no pnpm line, which the launcher installs the office with; ${pnpmLine}`],
    [`[tools]\n${sfwLine}\n`, `machine.mise.toml has no pnpm line, which the launcher installs the office with; ${pnpmLine}`],
    ['[tools]\npnpm = "latest"\n', `machine.mise.toml gives pnpm "latest", not one exact version, which the launcher installs the office with; ${pnpmLine}`],
    ['[tools]\npnpm = "12"\n', `machine.mise.toml gives pnpm "12", not one exact version, which the launcher installs the office with; ${pnpmLine}`],
    ['[tools]\npnpm = ["12.29.0", "12.28.0"]\n', `machine.mise.toml gives pnpm ["12.29.0","12.28.0"], not one exact version, which the launcher installs the office with; ${pnpmLine}`],
    // Socket Firewall is required, under the starter's key only.
    ['[tools]\npnpm = "12.29.0"\n', `machine.mise.toml has no Socket Firewall line, which the launcher installs the office with; ${sfwAdd}`],
    ['[tools]\npnpm = "12.29.0"\nsfw = "1.16.1"\n"aqua:SocketDev/sfw-free" = "1.16.1"\n', `machine.mise.toml has no Socket Firewall line, which the launcher installs the office with; ${sfwAdd}`],
    ['[tools]\npnpm = "12.29.0"\n"github:SocketDev/sfw-free" = "1.16"\n', `machine.mise.toml gives Socket Firewall "1.16", not one exact version, which the launcher installs the office with; ${sfwAdd}`],
  ];
  for (const [text, message] of cases) {
    if (text !== undefined) {
      machine(text);
    }
    expect((await failureOf(f.tools(true))).message).toBe(message);
  }
  expect(f.fake.calls).toEqual([]);
  expect(f.github.asked).toEqual([]);
});

test("a mise in the project, or under a node_modules, is refused before anything runs it", async () => {
  machine(`[tools]\npnpm = "12.29.0"\n${sfwLine}\n`);
  for (const folder of [join(root, "bin"), join(home, "elsewhere/node_modules/.bin")]) {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "mise"), "#!/bin/sh\necho ran >> \"$0.ran\"\n", { mode: 0o755 });
    const f = host({ path: `${folder}:/usr/bin:/bin` });

    expect((await failureOf(f.tools(true))).message).toBe(`Refusing project-local mise: ${join(folder, "mise")}`);
    expect(f.fake.calls).toEqual([]);
    expect(existsSync(join(folder, "mise.ran"))).toBe(false);
  }
});
