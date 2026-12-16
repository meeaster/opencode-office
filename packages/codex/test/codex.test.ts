import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { Effect } from "effect";

import { run } from "../../../test/support/effect.ts";
import codex from "../office.ts";
import { holdsCodex, install, installDir, installerCommand, installerEnvironment, installerText, installerUrl, pathNotice } from "../scripts/install.ts";
import { fakeMachine } from "../../../test/support/host-machine.ts";

const scripts = join(import.meta.dir, "../scripts");
let root: string;
let home: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "codex-package-")));
  home = join(root, "home");
  mkdirSync(home);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function write(path: string, text: string, mode = 0o644): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, { mode });

  return path;
}

test("the installer is OpenAI's, refused when its download isn't a shell script, and run by sh with no --release and its questions answered no", () => {
  expect(installerUrl).toBe("https://chatgpt.com/codex/install.sh");
  expect(installerText(installerUrl, 200, "#!/bin/sh\n")).toBe("#!/bin/sh\n");
  expect(() => installerText(installerUrl, 500, "#!/bin/sh\n")).toThrow("https://chatgpt.com/codex/install.sh answered 500");
  expect(() => installerText(installerUrl, 200, "<!doctype html>")).toThrow("https://chatgpt.com/codex/install.sh didn't answer with a shell script");
  expect(installerCommand("/tmp/x/install.sh")).toEqual(["sh", "/tmp/x/install.sh"]);
});

const npm = (dir: string) => dir === "/npm/bin" || dir === "/opt/homebrew/bin";

test("the installer gets its install folder first on PATH and no other folder holding a codex, so it never writes a startup file", () => {
  const env = { HOME: "/h", PATH: "/usr/local/bin:/npm/bin:/h/.local/bin:/opt/homebrew/bin:/usr/bin", CODEX_NON_INTERACTIVE: "false", LANG: "C" };

  expect(installerEnvironment(env, npm)).toEqual({ HOME: "/h", LANG: "C", CODEX_NON_INTERACTIVE: "1", PATH: "/h/.local/bin:/usr/local/bin:/usr/bin" });
  // The installer honours CODEX_INSTALL_DIR, so that folder goes first instead.
  expect(installerEnvironment({ ...env, CODEX_INSTALL_DIR: "/opt/codex/bin" }, npm).PATH).toBe("/opt/codex/bin:/usr/local/bin:/h/.local/bin:/usr/bin");
  expect(installerEnvironment({ HOME: "/h" }, npm).PATH).toBe("/h/.local/bin:");
  expect(installDir({ HOME: "/h", CODEX_INSTALL_DIR: "" })).toBe("/h/.local/bin");
  expect(() => installDir({})).toThrow("HOME isn't set");
});

test("a folder holds a codex when an executable file has that name", () => {
  write(join(root, "npm/codex"), "#!/usr/bin/env node\n", 0o755);
  write(join(root, "plain/codex"), "not executable\n");
  mkdirSync(join(root, "folder/codex"), { recursive: true });

  expect([holdsCodex(join(root, "npm")), holdsCodex(join(root, "plain")), holdsCodex(join(root, "folder")), holdsCodex(join(root, "missing"))]).toEqual([true, false, false, false]);
});

test("the notice names a missing install folder on the caller's PATH, and nothing when it is there", () => {
  expect(pathNotice({ HOME: "/h", PATH: "/usr/bin" })).toBe("/h/.local/bin isn't on your PATH: add it in your shell's startup file to run codex by name (office didn't edit any)");
  expect(pathNotice({ HOME: "/h", PATH: "/usr/bin:/h/.local/bin" })).toBeUndefined();
});

test("install runs the downloaded installer from a temporary file, in the caller's home, and removes the file", async () => {
  const installer = '#!/bin/sh\nset -eu\nprintf "%s %s %s\\n" "$0" "$#" "$CODEX_NON_INTERACTIVE" > "$HOME/ran"\nprintf "%s\\n" "$PATH" > "$HOME/path"\n';
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(installer) });

  try {
    const npm = write(join(root, "npm-bin/codex"), "#!/usr/bin/env node\n", 0o755);

    expect(await install({ url: `${server.url.origin}/install.sh`, env: { HOME: home, PATH: `${dirname(npm)}:${process.env.PATH}` } })).toBe(0);
    const [file, count, quiet] = readFileSync(join(home, "ran"), "utf8").trim().split(" ");

    expect([count, quiet]).toEqual(["0", "1"]);
    expect(readFileSync(join(home, "path"), "utf8")).toBe(`${home}/.local/bin:${process.env.PATH}\n`);
    expect(existsSync(dirname(file ?? ""))).toBe(false);
  } finally {
    await server.stop(true);
  }
});

/** A standalone install: the launcher links to `current`'s bin/codex, which records how it ran. */
function standalone(codexHome = join(home, ".codex")): void {
  const release = join(codexHome, "packages/standalone/releases/9.9.9-x86_64-unknown-linux-musl");

  write(join(release, "bin/codex"), '#!/bin/sh\nprintf "%s\\n" "$*" > "$HOME/called"\nenv | sort > "$HOME/env"\npwd > "$HOME/cwd"\n', 0o755);
  symlinkSync(release, join(codexHome, "packages/standalone/current"));
  mkdirSync(join(home, ".local/bin"), { recursive: true });
  symlinkSync(join(codexHome, "packages/standalone/current/bin/codex"), join(home, ".local/bin/codex"));
}

/** The update job's script, as cron runs it, with a provider key and a proxy in its environment. */
function update(extra: Record<string, string> = {}) {
  const result = Bun.spawnSync(["/bin/sh", join(scripts, "update.sh")], {
    cwd: root, stderr: "pipe", stdout: "pipe",
    env: { HOME: home, PATH: "/usr/bin:/bin", OPENAI_API_KEY: "not for the updater", https_proxy: "http://127.0.0.1:9", ...extra },
  });

  return { code: result.exitCode, out: result.stdout.toString(), error: result.stderr.toString() };
}

test("the update job runs `codex update` on the standalone launcher, with no provider key or proxy, from /", () => {
  standalone();

  expect(update()).toMatchObject({ code: 0, out: `running ${home}/.local/bin/codex update\n` });
  expect(readFileSync(join(home, "called"), "utf8")).toBe("update\n");
  expect(readFileSync(join(home, "cwd"), "utf8")).toBe("/\n");
  const env = readFileSync(join(home, "env"), "utf8").trim().split("\n");

  expect(env).toEqual(expect.arrayContaining(["CI=1", "CODEX_NON_INTERACTIVE=1", `HOME=${home}`, `PATH=${home}/.local/bin:/usr/bin:/bin`]));
  expect(env.filter(line => /^(OPENAI_API_KEY|https_proxy)=/.test(line))).toEqual([]);
});

test("the launcher follows CODEX_HOME, and accepts a release's older layout with codex at its top", () => {
  const codexHome = join(root, "codex-home");
  const release = join(codexHome, "packages/standalone/releases/0.1.0");

  write(join(release, "codex"), '#!/bin/sh\nprintf "%s\\n" "$*" > "$HOME/called"\n', 0o755);
  symlinkSync(release, join(codexHome, "packages/standalone/current"));
  mkdirSync(join(home, ".local/bin"), { recursive: true });
  symlinkSync(join(codexHome, "packages/standalone/current/codex"), join(home, ".local/bin/codex"));

  expect(update({ CODEX_HOME: codexHome }).code).toBe(0);
  expect(readFileSync(join(home, "called"), "utf8")).toBe("update\n");
});

test("a missing launcher skips the job and another launcher fails without updating through PATH", () => {
  expect(update()).toMatchObject({ code: 0, error: "Codex needs its standalone ~/.local/bin/codex launcher for unattended updates; mise run codex:install installs it\n" });

  write(join(home, ".local/bin/codex"), '#!/bin/sh\ntouch "$HOME/called"\n', 0o755);
  expect(update()).toMatchObject({ code: 1, error: "Codex needs its standalone ~/.local/bin/codex launcher for unattended updates\n" });
  expect(existsSync(join(home, "called"))).toBe(false);
});

test("check fails only a launcher that is there but isn't the standalone one", async () => {
  const office = join(root, "office");
  const inputs = {
    office: { dir: office, name: "test", launcher: "office" },
    machineData: join(office, "state/data/codex"),
    settings: {},
    entries: () => [],
    host: { timers: { set: () => Effect.succeed([]), clear: () => Effect.succeed([]), status: () => Effect.succeed([]) } },
    machine: fakeMachine(),
  };
  const previous = { HOME: process.env.HOME };

  mkdirSync(join(office, ".office/packages"), { recursive: true });
  symlinkSync(join(import.meta.dir, ".."), join(office, ".office/packages/codex"));
  process.env.HOME = home;

  try {
    expect(await run(codex.check!(inputs))).toEqual([]);
    write(join(home, ".local/bin/codex"), "#!/bin/sh\n", 0o755);
    expect(await run(codex.check!(inputs))).toEqual([{ level: "failed", message: "Codex needs its standalone ~/.local/bin/codex launcher for unattended updates" }]);
    rmSync(join(home, ".local/bin/codex"));
    standalone();
    expect(await run(codex.check!(inputs))).toEqual([]);
  } finally {
    Object.assign(process.env, previous);
  }
});
