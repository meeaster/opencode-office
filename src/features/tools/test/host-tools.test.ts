import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { hostFolders } from "../../../../test/support/machine-folders.ts";

import { ghLink, installedTool, officeTool, officeToolNamed, onboardHostTools, requireOfficeTool, startingVersions } from "../host-tools.ts";
import { hostToolsRoot } from "../tools-root.ts";
import { authoritativeDigest, installMise, miseAsset, unsupportedHost } from "../mise-bootstrap.ts";
import { loadOffice } from "../../../office.ts";
import type { Office } from "../../../office.ts";
import { toolPath } from "../../../tool.ts";
import type { Release } from "../github-releases.ts";
import { selectToolRelease } from "../releases.ts";
import type { Candidate } from "../releases.ts";
import { fakeGitHubReleases, githubRelease } from "../../../../test/support/github-releases.ts";
import { activate } from "../applied.ts";
import { wantedFirewall } from "../firewall.ts";
import { hostWrappers } from "../sfw.ts";
import { atTime, failureOf, run } from "../../../../test/support/effect.ts";
import { fakeMise as inMemory, miseFailure } from "../../../../test/support/mise.ts";
import { Effect, Layer, Schema } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { readOffice } from "../../../../test/support/office.ts";
import { hostPlatform, writeApplied } from "../runtime-pins.ts";
import { defaultPins, writeLock } from "../../../versions.ts";

let dir: string;
const previous = { PATH: process.env.PATH, XDG_DATA_HOME: process.env.XDG_DATA_HOME };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "office-host-tools-"));
  process.env.PATH = join(dir, "path");
  process.env.XDG_DATA_HOME = join(dir, "data");
  mkdirSync(process.env.PATH, { recursive: true });
});

afterEach(() => {
  for (const key of ["PATH", "XDG_DATA_HOME"] as const) {
    if (previous[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = previous[key];
    }
  }

  rmSync(dir, { recursive: true, force: true });
});

function release(version: string, published = "2026-11-10T12:00:00Z"): Release {
  return { tag_name: `v${version}`, target_commitish: "main", prerelease: false, draft: false, published_at: published, assets: [] };
}

function candidate(version = "2026.11.7"): Candidate {
  const selected = release(version);

  return { version, published: "2026-11-10T12:00:00Z", release: selected };
}

function executable(path: string, version: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `#!${process.execPath}\nconsole.log(${JSON.stringify(version)});\n`, { mode: 0o755 });
}

async function office(): Promise<Office> {
  const root = join(dir, "office");

  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "office.yaml"), "name: t\nopencode: { mode: host, url: http://127.0.0.1:49374 }\n");

  return readOffice(root);
}

/** Setup's dependencies step, six days after `candidate()` was published, when GitHub lists it as mise's only release, with `mise`. */
function onboarding(office: Office, installDeps: boolean, confirm: ((text: string) => Effect.Effect<string>) | undefined, mise = memoryMise()) {
  const github = fakeGitHubReleases({ releases: { "jdx/mise": [candidate().release] } });

  return atTime(Date.parse("2026-11-16T12:00:00Z"), onboardHostTools(office, installDeps, confirm)).pipe(Effect.provide(Layer.merge(github.layer, mise.layer)));
}

/** Where the fake mise installs a tool's commands. */
const installs = () => join(dir, "installs");

/** Puts `command` of `tool` at `version` among the fake mise's installs. */
function installed(tool: string, version: string, command = tool): string {
  const path = join(installs(), tool, version, command);

  executable(path, command === "gh" ? `gh version ${version} (2026-11-01)` : `${command} ${version}`);

  return path;
}

// A real subprocess seam, not a module mock: records each request with its folder and whether it
// read config, and installs, finds and lists tools in a folder of its own, as mise does.
function fakeMise(at = join(dir, "path/mise"), version = "2026.11.7", { fail = "" } = {}): void {
  executable(at, version);
  writeFileSync(at, `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const installs = ${JSON.stringify(installs())};
fs.appendFileSync(${JSON.stringify(join(dir, "requests"))}, JSON.stringify({ args, cwd: process.cwd(), noConfig: process.env.MISE_NO_CONFIG }) + "\\n");
const commands = (tool) => tool === "age" ? ["age", "age-keygen"] : [tool];
const write = (file, line) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, "#!${process.execPath}\\nconsole.log(" + JSON.stringify(line) + ");\\n", { mode: 0o755 }); };
if (args[0] === "--version") { console.log(${JSON.stringify(version)}); process.exit(0); }
if (args[0] === "install") {
  for (const spec of args.slice(1)) {
    const [tool, version] = spec.split("@");
    if (tool === ${JSON.stringify(fail)}) continue;
    for (const command of commands(tool)) write(path.join(installs, tool, version, command), command === "gh" ? "gh version " + version + " (2026-11-01)" : command + " " + version);
  }
  process.exit(0);
}
if (args[0] === "which") {
  const [tool, version] = args[2].replace("--tool=", "").split("@");
  const file = path.join(installs, tool, version, args[1]);
  if (!fs.existsSync(file)) process.exit(1);
  console.log(file);
  process.exit(0);
}
if (args[0] === "ls") {
  const folder = path.join(installs, args[3]);
  console.log(JSON.stringify((fs.existsSync(folder) ? fs.readdirSync(folder) : []).map((version) => ({ version, installed: true, active: false }))));
  process.exit(0);
}
process.exit(1);
`, { mode: 0o755 });
}

/** The commands of each of the office package's tools. */
const commandsOf = (tool: string) => tool === "age" ? ["age", "age-keygen"] : [tool];

/**
 * mise in memory, at `at` reporting `version`: it installs a tool's commands in a folder of its
 * own (but `fail`'s), and finds and lists what is there, as mise does. Once host-tools holds a
 * mise, that copy is the host's, reporting the version its file echoes.
 */
function memoryMise({ at = join(dir, "path/mise"), version = "2026.11.7", fail = "" } = {}) {
  const managed = () => join(hostToolsRoot(hostFolders()), "bin/mise");

  return inMemory({ executable: at, versions: { [at]: version } }, {
    executable: Effect.sync(() => existsSync(managed()) ? managed() : at),
    version: path => Effect.sync(() => path === at ? version : /^echo (\S+)$/m.exec(readFileSync(path, "utf8"))?.[1]),
    installed: (_mise, tool) => Effect.sync(() => existsSync(join(installs(), tool)) ? readdirSync(join(installs(), tool)) : []),
    installedExecutable: (_mise, tool, release, command) => Effect.sync(() => existsSync(join(installs(), tool, release, command)) ? join(installs(), tool, release, command) : undefined),
    installHost: (_program, specs) => Effect.sync(() => {
      for (const spec of specs) {
        const [tool, release] = spec.split("@");

        if (tool !== fail) {
          for (const command of commandsOf(tool)) {
            installed(tool, release, command);
          }
        }
      }
    }),
  });
}

const Request = Schema.fromJsonString(Schema.Struct({ args: Schema.Array(Schema.String), cwd: Schema.String, noConfig: Schema.optionalKey(Schema.String) }));

type Request = typeof Request.Type;

function requests(): Array<Request> {
  const path = join(dir, "requests");

  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").map((line) => Schema.decodeUnknownSync(Request)(line)) : [];
}


test("three days means 72 hours inclusive; prereleases, drafts, invalid dates and floating tags never qualify", () => {
  const now = Date.parse("2026-11-16T12:00:00Z");
  const tooYoung = release("2026.11.9", "2026-11-13T12:00:00.001Z");
  const exact = release("2026.11.8", "2026-11-13T12:00:00Z");
  const preview = { ...release("2026.12.0"), prerelease: true };

  const chosen = selectToolRelease("mise", [
    release("2026.11.6"), tooYoung, exact, preview,
    release("2026.12.1-rc.1"), { ...release("2026.12.2"), draft: true },
    release("2026.12.3", "invalid"), release("latest"),
  ], "3d", now);

  expect(chosen.chosen?.version).toBe("2026.11.8");
  expect(chosen.tooNew).toEqual(["2026.11.9"]);
});

/** mise `version`'s release file, the GitHub release publishing it for linux-x64, and an HTTP client serving it that records each URL asked for. */
function miseDownload(version: string) {
  const text = `#!/bin/sh\necho ${version}\n`;
  const digest = `sha256:${createHash("sha256").update(text).digest("hex")}`;
  const urls: Array<string> = [];
  const http = Layer.succeed(HttpClient.HttpClient, HttpClient.make(request => Effect.sync(() => {
    urls.push(request.url);

    return HttpClientResponse.fromWeb(request, new Response(text));
  })));

  return { text, digest, urls, http, release: githubRelease(`v${version}`, "2026-11-29T00:00:00Z", { assets: { [miseAsset(version)]: digest } }) };
}

/** An office pinning mise `version`, its office.lock recording `digest` for it, its state in ./state. */
async function pinningOffice(version: string, digest: string): Promise<Office> {
  const root = join(dir, "office");

  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "office.yaml"), `name: t\nstate: ./state\nopencode: { mode: host, url: http://127.0.0.1:49374 }\ntools:\n  mise: ${version}\n`);
  await run(writeLock(root, { ...defaultPins, mise: { version, digest } }));

  return readOffice(root);
}

test.skipIf(hostPlatform() !== "linux-x64")("setup installs the mise the office's shared tools run, office.yaml's pin before anything is applied, not the newest release, checked against office.lock", async () => {
  const pinned = miseDownload("2026.11.15");
  const github = fakeGitHubReleases({ releases: { "jdx/mise": [miseDownload("2026.11.16").release, pinned.release] } });
  const managed = join(hostToolsRoot(hostFolders()), "bin/mise");
  const setup = (office: Office, mise = memoryMise({ version: "2026.11.14" })) => onboardHostTools(office, true, undefined).pipe(Effect.provide(Layer.mergeAll(github.layer, mise.layer, pinned.http)));

  // A release file office.lock doesn't record installs nothing.
  expect(await failureOf(setup(await pinningOffice("2026.11.15", `sha256:${"0".repeat(64)}`)))).toMatchObject({ message: `${miseAsset("2026.11.15")} doesn't match office.lock's SHA-256; nothing was installed` });
  expect(existsSync(managed)).toBe(false);

  const mise = memoryMise({ version: "2026.11.14" });

  await run(setup(await pinningOffice("2026.11.15", pinned.digest), mise));

  expect(github.asked).toEqual(["release jdx/mise v2026.11.15", "release jdx/mise v2026.11.15"]);
  expect(pinned.urls).toEqual([pinned.release.assets[0]?.browser_download_url, pinned.release.assets[0]?.browser_download_url]);
  expect(readFileSync(managed, "utf8")).toBe(pinned.text);
  // The office's tools install with the mise it just installed.
  expect(mise.asked("installHost").map(call => call.args[0])).toEqual([{ argv: [managed] }]);
});

test.skipIf(hostPlatform() !== "linux-x64")("once office up applied a mise, setup installs that one, with applied.json's digest, while office.yaml's bump waits for office up --upgrade", async () => {
  const applied = miseDownload("2026.11.14");
  const bump = miseDownload("2026.11.15");
  const github = fakeGitHubReleases({ releases: { "jdx/mise": [bump.release, applied.release] } });
  const office = await pinningOffice("2026.11.15", bump.digest);
  const setup = (mise: ReturnType<typeof memoryMise>) => onboardHostTools(office, true, undefined).pipe(Effect.provide(Layer.mergeAll(github.layer, mise.layer, applied.http)));

  await run(writeApplied(office, { ...defaultPins, mise: { version: "2026.11.14", digest: applied.digest } }));

  // The host's mise reports the applied version: nothing to install, nothing asked of GitHub.
  await run(setup(memoryMise({ version: "2026.11.14" })));
  expect(github.asked).toEqual([]);

  await run(setup(memoryMise({ version: "2026.11.13" })));
  expect(github.asked).toEqual(["release jdx/mise v2026.11.14"]);
  expect(readFileSync(join(hostToolsRoot(hostFolders()), "bin/mise"), "utf8")).toBe(applied.text);
});

test("the office package starts every office at exact versions of the tools the CLI runs", () => {
  expect(Object.keys(startingVersions())).toEqual(["sops", "age", "gh", "pre-commit"]);

  for (const version of Object.values(startingVersions())) {
    expect(version).toMatch(/^\d+\.\d+\.\d+$/);
  }
});

test("an office's own pin of one of these tools is recognized under its registry name or another backend", () => {
  expect(["sops", "aqua:getsops/sops", "github:getsops/sops[bin=sops]", "gh", "cli/cli", "ubi:cli/cli", "aqua:FiloSottile/age", "pypi:pre-commit", "node", "npm:sops", "aqua:cli/cli-extra"].map(officeToolNamed)).toEqual(["sops", "sops", "sops", "gh", "gh", "gh", "age", "pre-commit", undefined, undefined, undefined]);
});

test("until the shared tools apply one, the newest copy mise installed or on PATH serves, from any folder; with none, the error says how to install it", async () => {
  fakeMise();

  const older = installed("age", "1.2.0", "age-keygen");

  expect((await run(officeTool(await office(), "age-keygen")))).toEqual({ path: older, version: "1.2.0", managed: false });

  // No shims, PATH entry or session-local selection: a new process from another folder finds it too.
  const child = Bun.spawnSync([process.execPath, "-e", `import {requireOfficeTool} from ${JSON.stringify(toolPath("src/features/tools/host-tools.ts"))}; import {readOffice} from ${JSON.stringify(toolPath("test/support/office.ts"))}; import {run} from ${JSON.stringify(toolPath("test/support/effect.ts"))}; console.log(await run(requireOfficeTool(await readOffice(${JSON.stringify(join(dir, "office"))}), "age-keygen")));`], { env: process.env, cwd: tmpdir() });

  expect(new TextDecoder().decode(child.stdout).trim()).toBe(older);

  executable(join(dir, "path/age-keygen"), "v1.2.1");

  expect((await run(officeTool(await office(), "age-keygen")))?.path).toBe("age-keygen");
  expect((await failureOf(requireOfficeTool(await office(), "gh"))).message).toContain("office setup --install-deps installs the office package's version (office up then applies the office's shared tool)");
});

test("unattended missing dependencies require permission and do not create managed state", async () => {
  expect((await failureOf(onboarding(await office(), false, undefined))).message).toContain("--install-deps");
  expect(existsSync(hostToolsRoot(hostFolders()))).toBe(false);
});

test("an authorized setup installs the office package's starting versions with mise, once, through the office's install command, and links gh", async () => {
  const mise = memoryMise();

  await run(onboarding(await office(), true, undefined, mise));

  // No Socket Firewall office installed here: the install command is mise itself.
  expect(mise.asked("installHost").map(call => call.args)).toEqual([[{ argv: [join(dir, "path/mise")] }, Object.entries(startingVersions()).map(([tool, version]) => `${tool}@${version}`)]]);
  expect((await run(requireOfficeTool(await office(), "sops").pipe(Effect.provide(mise.layer))))).toBe(join(installs(), `sops/${startingVersions().sops}/sops`));
  expect(readlinkSync(await run(ghLink))).toBe(join(installs(), "gh/2.104.0/gh"));

  const again = memoryMise();

  await run(onboarding(await office(), false, () => Effect.die(new Error("unexpected prompt")), again));
  expect(again.asked("installHost")).toEqual([]);
});

test("declining keeps compatible tools on PATH, with one prompt and no install", async () => {
  executable(join(dir, "path/sops"), "sops 3.12.0");
  executable(join(dir, "path/age"), "1.2.0");
  executable(join(dir, "path/age-keygen"), "1.2.0");

  const prompts: Array<string> = [];
  const mise = memoryMise();

  await run(onboarding(await office(), false, (text) => Effect.sync(() => {
    prompts.push(text);

    return "no";
  }), mise));

  expect(prompts).toEqual(["Install the office's tools? [yes/no]"]);
  expect(mise.asked("installHost")).toEqual([]);
  expect((await run(officeTool(await office(), "sops").pipe(Effect.provide(mise.layer))))?.version).toBe("3.12.0");
});

test("once the office's gh is installed, bin/gh in host-tools links to it, replacing a link to another gh", async () => {
  executable(join(dir, "other/gh"), "gh 2.103.3");
  mkdirSync(join(hostToolsRoot(hostFolders()), "bin"), { recursive: true });
  symlinkSync(join(dir, "other/gh"), await run(ghLink));

  await run(onboarding(await office(), true, undefined));

  expect(readlinkSync(await run(ghLink))).toBe(join(installs(), "gh/2.104.0/gh"));
});

test("a required tool mise didn't install fails setup; an optional one only warns", async () => {
  expect((await failureOf(onboarding(await office(), true, undefined, memoryMise({ fail: "sops" })))).message).toContain("mise didn't install sops 3.13.3");

  rmSync(installs(), { recursive: true });
  rmSync(hostToolsRoot(hostFolders()), { recursive: true, force: true });
  const mise = memoryMise({ fail: "gh" });

  await run(onboarding(await office(), true, undefined, mise));

  expect((await run(officeTool(await office(), "sops").pipe(Effect.provide(mise.layer))))?.version).toBe("3.13.3");
  expect(existsSync(await run(ghLink))).toBe(false);
});

test("an install mise fails leaves what it didn't install missing: setup fails naming it, and mise's output stays off the console", async () => {
  const mise = inMemory(memoryMise().world, { installHost: () => Effect.fail(miseFailure("mise ERROR sops: download failed\n", 1, "fetching sops\n")) });
  const printed: Array<string> = [];
  const log = console.log;

  console.log = (line: string) => printed.push(line);

  try {
    expect((await failureOf(onboarding(await office(), true, undefined, mise))).message).toStartWith(`mise didn't install sops ${startingVersions().sops}, age ${startingVersions().age}, age-keygen ${startingVersions().age}`);
  } finally {
    console.log = log;
  }

  expect(printed.join("\n")).not.toContain("fetching sops");
});

test("a tool mise installed that doesn't run is named as such, not as a failed download", async () => {
  // What mise leaves without Python 3: the command is there, but it can't run.
  const broken = join(installs(), "pre-commit", startingVersions()["pre-commit"], "pre-commit");

  mkdirSync(dirname(broken), { recursive: true });
  writeFileSync(broken, "#!/nonexistent/python3\n", { mode: 0o755 });

  const printed: Array<string> = [];
  const log = console.log;

  console.log = (line: string) => printed.push(line);

  try {
    await run(onboarding(await office(), true, undefined, memoryMise({ fail: "pre-commit" })));
  } finally {
    console.log = log;
  }

  expect(printed.at(-1)).toBe(`Warning: mise installed pre-commit ${startingVersions()["pre-commit"]} (it needs Python 3), but it doesn't run on this host (\`--version\` fails); install what it needs and rerun office setup`);
});

test("office and the generated firewall wrapper use the managed mise ahead of an older mise on PATH", async () => {
  const managed = join(hostToolsRoot(hostFolders()), "bin/mise");
  const external = join(dir, "path/mise");
  const native = join(dir, "native/mise");
  const wrapper = join(hostWrappers(hostFolders()), "mise");
  const config = await office();

  const wrapperText = async () => {
    const entry = (await run(wantedFirewall(config))).wanted.find(({ file }) => file.path === wrapper);

    return entry && "text" in entry ? entry.text : undefined;
  };

  executable(external, "2026.11.2");
  expect((await run(installedTool("mise")))?.path).toBe(external);
  mkdirSync(dirname(native));
  copyFileSync("/usr/bin/false", native);
  process.env.PATH += `:${dirname(native)}`;
  expect(await wrapperText()).toContain(native);
  executable(managed, "2026.11.7");
  expect((await run(installedTool("mise")))?.path).toBe(managed);

  const text = await wrapperText();

  if (text === undefined) {
    throw Error("expected a mise wrapper");
  }
  mkdirSync(dirname(wrapper), { recursive: true });
  writeFileSync(wrapper, text, { mode: 0o755 });
  const result = Bun.spawnSync([wrapper, "--version"]);

  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(result.stdout.toString().trim()).toBe("2026.11.7");
  executable(external, "2026.11.99");
  expect((await run(installedTool("mise")))?.path).toBe(managed);
});

test("integrity failures fail closed, and bootstrap checks the exact executable version before selection", async () => {
  const bytes = new TextEncoder().encode(`#!${process.execPath}\nconsole.log("2026.11.7");\n`);
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(bytes) });
  const selected = candidate();
  const asset = { name: miseAsset(selected.version), state: "uploaded", digest: `sha256:${"0".repeat(64)}`, browser_download_url: `http://127.0.0.1:${server.port}/mise` };

  selected.release.assets.push(asset);

  try {
    const install = () => installMise(selected);

    expect((await failureOf(install())).message).toContain("SHA-256 verification");
    expect((await run(installedTool("mise")))).toBeUndefined();
    expect(readdirSync(join(hostToolsRoot(hostFolders()), "bin"))).toEqual([]);
    asset.digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    await run(install());
    expect((await run(installedTool("mise")))?.version).toBe("2026.11.7");
    selected.version = "2026.11.8";
    asset.name = miseAsset(selected.version);
    expect((await failureOf(install())).message).toContain("does not report");
    expect((await run(installedTool("mise")))?.version).toBe("2026.11.7");
    expect(readdirSync(join(hostToolsRoot(hostFolders()), "bin"))).toEqual(["mise"]);
  } finally {
    await server.stop(true);
  }

  expect(authoritativeDigest(null)).toBeUndefined();
  expect(authoritativeDigest("sha256:abc")).toBeUndefined();
  expect(unsupportedHost("win32", "x64")?.message).toContain("WSL");
});

test("setup leaves to the shared tools a tool they apply, and the CLI runs their executable", async () => {
  const mise = memoryMise();
  const root = join(dir, "host-office");
  const state = join(dir, "host-state");
  const bin: Record<string, { path: string; sha256: string }> = {};

  for (const command of ["sops", "age", "age-keygen", "gh", "pre-commit"]) {
    const path = join(state, "tools/mise/installs", command, command);

    executable(path, `${command} 9.9.9`);
    bin[command] = { path, sha256: `sha256:${createHash("sha256").update(readFileSync(path)).digest("hex")}` };
  }

  await run(activate({ state }, { tools: new Map([["shared", { version: "9.9.9", identity: "test", names: [], bin }]]), highest: new Map([["shared", "9.9.9"]]) }));
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "office.yaml"), `name: t\nstate: ${state}\nopencode: {mode: host, url: 'http://127.0.0.1:49999'}\n`);
  const host = await readOffice(root);

  await run(onboarding(host, false, () => Effect.die(new Error("unexpected prompt")), mise));

  expect(mise.asked("installHost")).toEqual([]);
  expect((await run(requireOfficeTool(host, "sops")))).toBe(bin.sops.path);
  expect((await run(officeTool(host, "gh")))).toEqual({ path: bin.gh.path, version: "9.9.9", managed: true });
});
