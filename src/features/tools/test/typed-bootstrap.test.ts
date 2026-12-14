import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ConfigProvider, Effect, Layer } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import { capturingLog, expectOfficeError, failureOf, run } from "../../../../test/support/effect.ts";
import { fakeGitHubReleases, githubRelease } from "../../../../test/support/github-releases.ts";
import { fakeMise, fixtureRegistry } from "../../../../test/support/mise.ts";
import { sha256 } from "../../../lib/hash.ts";
import { gatherProject } from "../../../typed-gather.ts";
import { defaultPins } from "../../../versions.ts";
import { resolveTools } from "../../../schema.ts";
import { writeRuntimeLock } from "../../../../test/support/runtime-lock.ts";
import { miseAsset } from "../mise-bootstrap.ts";

/** office.lock records the digest of mise's linux-x64 file, which only this platform's install checks. */
const linuxX64 = process.platform === "linux" && process.arch === "x64";

const core = resolve(import.meta.dir, "../../../..");
const version = "2026.11.15";
const bytes = `fixture mise ${version}`;
const digest = `sha256:${sha256(bytes)}`;
let home: string;
let root: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "office-registry-"));
  root = join(home, "studio");
  mkdirSync(join(root, "node_modules/@office"), { recursive: true });
  symlinkSync(core, join(root, "node_modules/@office/core"));
  symlinkSync(join(core, "node_modules/effect"), join(root, "node_modules/effect"));
  writeFileSync(join(root, "office.ts"), `
    import { appendFileSync } from "node:fs";
    import { Office } from "@office/core";
    import { Standard } from "@office/core/standard";
    import { Effect } from "effect";
    export default Office.define({ name: "studio" }, Effect.gen(function* () {
      appendFileSync(import.meta.dir + "/evaluated", "1");
      yield* Standard();
    }));
  `);
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function host(wrong: boolean, registry = fixtureRegistry, releaseDigest = digest) {
  const managed = join(home, "data/office/host-tools/bin/mise");
  const path = join(home, "path-mise");
  if (wrong) {
    writeFileSync(path, "other version");
  }
  const mise = fakeMise({ registry }, {
    executable: Effect.sync(() => existsSync(managed) ? managed : wrong ? path : undefined),
    version: file => Effect.sync(() => readFileSync(file, "utf8") === bytes ? version : "1.2.3"),
  });
  const github = fakeGitHubReleases({ releases: {
    "jdx/mise": [githubRelease(`v${version}`, "2026-11-15T00:00:00Z", { assets: { [miseAsset(version)]: releaseDigest } })],
  } });
  const http = Layer.succeed(HttpClient.HttpClient, HttpClient.make(request => Effect.sync(() =>
    HttpClientResponse.fromWeb(request, new Response(bytes)))));
  const gather = (setup?: { installDeps: boolean }) => capturingLog(gatherProject({
    root, minimumReleaseAgeHours: 72, collections: [{ name: "@office/core", folder: core, commit: "a".repeat(40) }],
  }, setup), []).pipe(
    Effect.provide(Layer.mergeAll(mise.layer, github.layer, http)),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({
      env: { HOME: home, XDG_DATA_HOME: join(home, "data"), XDG_STATE_HOME: join(home, "state") },
    })),
  );
  return { managed, path, mise, github, gather };
}

const lock = (checksum = digest) => writeRuntimeLock({
  dir: root, name: "studio", state: join(home, "state"), git: undefined, opencode: undefined,
  tools: resolveTools({ tools: { executor: { minimum_release_age: "7d" } } }), socketFirewall: true, packages: [], plugins: [],
}, { version, digest: checksum });

for (const wrong of [false, true]) {
  const state = wrong ? "wrong" : "missing";
  test(`${state} mise without consent gives the setup remedy without querying releases or the registry`, async () => {
    const f = host(wrong);
    const error = await failureOf(f.gather(wrong ? { installDeps: false } : undefined));
    expectOfficeError(error, "office setup --install-deps");
    expect(error.message).toContain(defaultPins.mise.version);
    expect(f.github.asked).toEqual([]);
    expect(f.mise.asked("registry")).toEqual([]);
    expect(existsSync(f.managed)).toBe(false);
  });

  test(`setup installs the tracked mise over a ${state} host choice before admission, evaluating once`, async () => {
    await lock();
    const f = host(wrong);
    expect((await run(f.gather({ installDeps: true }))).gather.complete).toBe(true);
    expect(f.github.asked).toEqual([`release jdx/mise v${version}`]);
    expect(f.mise.asked("registry").map(call => call.args)).toEqual([[f.managed]]);
    expect(readFileSync(join(root, "evaluated"), "utf8")).toBe("1");
    expect(readFileSync(f.managed, "utf8")).toBe(bytes);
    if (wrong) {
      expect(readFileSync(f.path, "utf8")).toBe("other version");
    }
  });
}

test("bootstrap never substitutes a built-in alias when the installed registry lacks a requirement", async () => {
  await lock();
  const f = host(false, {});
  expectOfficeError(await failureOf(f.gather({ installDeps: true })), "mise's registry doesn't name");
  expect(f.mise.asked("registry")).toHaveLength(1);
});

test("a mismatched authoritative digest prevents installation and registry access", async () => {
  const locked = linuxX64;
  const mismatch = `sha256:${"0".repeat(64)}`;
  await lock(locked ? mismatch : digest);
  const f = host(true, fixtureRegistry, locked ? digest : mismatch);
  expectOfficeError(await failureOf(f.gather({ installDeps: true })), locked ? "doesn't match office.lock" : "failed SHA-256 verification");
  expect(f.mise.asked("registry")).toEqual([]);
  expect(existsSync(f.managed)).toBe(false);
  expect(readFileSync(f.path, "utf8")).toBe("other version");
});

function parser() {
  const data = join(home, "data");
  const managed = join(data, "office/host-tools/bin");
  mkdirSync(managed, { recursive: true });
  const shim = join(managed, "mise");
  const probe = '#!/bin/sh\necho called >> "$HOME/probes"\necho 1.2.3\n';
  writeFileSync(shim, probe, { mode: 0o755 });
  const cli = (...args: Array<string>) => spawnSync(process.execPath, [
    "--no-install", join(core, "test/kernel/typed-cli/worker.fixture.ts"), root, ...args,
  ], {
    cwd: "/", encoding: "utf8",
    env: { ...process.env, HOME: home, XDG_DATA_HOME: data, XDG_STATE_HOME: join(home, "state"), XDG_CONFIG_HOME: join(home, "config") },
  });
  return { cli, shim, probe };
}

for (const flag of ["--help", "--unknown"]) {
  test(`setup --install-deps ${flag} never authorizes bootstrap or evaluates the owner`, () => {
    const { cli, shim, probe } = parser();
    const result = cli("setup", "--install-deps", flag);
    expect(result.status).toBe(flag === "--help" ? 0 : 1);
    expect(result.stdout + result.stderr).toContain(flag === "--help" ? "--install-deps" : flag);
    expect(existsSync(join(root, "evaluated"))).toBe(false);
    expect(existsSync(join(home, "probes"))).toBe(false);
    expect(readFileSync(shim, "utf8")).toBe(probe);
  });
}

test("setup with explicit consent requires policy bindings before probing mise", () => {
  const { cli, shim, probe } = parser();
  const setup = cli("setup", "--office", root, "--install-deps");
  expect(setup.status).toBe(1);
  expect(setup.stderr).toContain("run office pin");
  expect(readFileSync(join(root, "evaluated"), "utf8")).toBe("1");
  expect(existsSync(join(home, "probes"))).toBe(false);
  expect(readFileSync(shim, "utf8")).toBe(probe);
});

test("cold pin evaluates once without registry access or a host install", () => {
  const { cli, shim, probe } = parser();
  const pin = cli("pin", "--office", root);
  expect(pin.status).toBe(0);
  expect(readFileSync(join(root, "office.lock"), "utf8")).toContain(defaultPins.mise.digest);
  expect(readFileSync(join(root, "evaluated"), "utf8")).toBe("1");
  expect(existsSync(join(home, "probes"))).toBe(false);
  expect(readFileSync(shim, "utf8")).toBe(probe);
});

test("plan with a bound policy reports the setup remedy without replacing mise", async () => {
  await lock();
  const { cli, shim, probe } = parser();
  const plan = cli("plan");
  expect(plan.status).toBe(1);
  expect(plan.stderr).toContain("office setup --install-deps");
  expect(readFileSync(shim, "utf8")).toBe(probe);
});
