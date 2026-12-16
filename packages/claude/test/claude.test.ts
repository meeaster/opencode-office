import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { Effect } from "effect";

import { run } from "../../../test/support/effect.ts";
import claude from "../office.ts";
import { install, installerCommand, installerText, installerUrl } from "../scripts/install.ts";
import { fakeMachine } from "../../../test/support/host-machine.ts";

const scripts = join(import.meta.dir, "../scripts");
let root: string;
let home: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "claude-package-")));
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

test("the installer is Anthropic's, refused when its download isn't a shell script, and run by bash with no target", () => {
  expect(installerUrl).toBe("https://claude.ai/install.sh");
  expect(installerText(installerUrl, 200, "#!/bin/bash\necho hi\n")).toBe("#!/bin/bash\necho hi\n");
  expect(() => installerText(installerUrl, 403, "#!/bin/bash\n")).toThrow("https://claude.ai/install.sh answered 403");
  expect(() => installerText(installerUrl, 200, "<!doctype html>")).toThrow("https://claude.ai/install.sh didn't answer with a shell script");
  expect(installerCommand("/tmp/x/install.sh")).toEqual(["bash", "/tmp/x/install.sh"]);
});

test("install runs the downloaded installer from a temporary file, in the caller's home, and removes the file", async () => {
  const installer = '#!/bin/bash\nset -eu\nmkdir -p "$HOME/.local/bin"\nprintf "%s %s\\n" "$0" "$#" > "$HOME/ran"\nexit 3\n';
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => new URL(request.url).pathname === "/install.sh" ? new Response(installer) : new Response("<html>", { status: 404 }) });

  try {
    expect(await install({ url: `${server.url.origin}/install.sh`, env: { HOME: home, PATH: process.env.PATH } })).toBe(3);
    const [file, count] = readFileSync(join(home, "ran"), "utf8").trim().split(" ");

    expect(count).toBe("0");
    expect(file).toEndWith("/install.sh");
    expect(existsSync(dirname(file ?? ""))).toBe(false);
    expect(install({ url: `${server.url.origin}/missing`, env: { HOME: home } })).rejects.toThrow(`${server.url.origin}/missing answered 404`);
  } finally {
    await server.stop(true);
  }
});

/** A native install: the launcher links to a binary in Claude's versions folder that records how it ran. */
function native(data = join(home, ".local/share")): string {
  const binary = write(join(data, "claude/versions/9.9.9"), '#!/bin/sh\nprintf "%s\\n" "$*" > "$HOME/called"\nenv | sort > "$HOME/env"\npwd > "$HOME/cwd"\n', 0o755);

  mkdirSync(join(home, ".local/bin"), { recursive: true });
  symlinkSync(binary, join(home, ".local/bin/claude"));

  return binary;
}

/** The update job's script, as cron runs it, with a provider key and a proxy in its environment. */
function update(extra: Record<string, string> = {}) {
  const result = Bun.spawnSync(["/bin/sh", join(scripts, "update.sh")], {
    cwd: root, stderr: "pipe", stdout: "pipe",
    env: { HOME: home, PATH: "/usr/bin:/bin", LANG: "C.UTF-8", ANTHROPIC_API_KEY: "not for the updater", HTTPS_PROXY: "http://127.0.0.1:9", ...extra },
  });

  return { code: result.exitCode, out: result.stdout.toString(), error: result.stderr.toString() };
}

test("the update job runs `claude update` on the native launcher, with no provider key or proxy, from /", () => {
  native();

  expect(update()).toMatchObject({ code: 0, out: `running ${home}/.local/bin/claude update\n` });
  expect(readFileSync(join(home, "called"), "utf8")).toBe("update\n");
  expect(readFileSync(join(home, "cwd"), "utf8")).toBe("/\n");
  const env = readFileSync(join(home, "env"), "utf8").trim().split("\n");

  expect(env).toEqual(expect.arrayContaining(["CI=1", "DISABLE_AUTOUPDATER=1", `HOME=${home}`, "LANG=C.UTF-8", `PATH=${home}/.local/bin:/usr/bin:/bin`]));
  expect(env.filter(line => /^(ANTHROPIC_API_KEY|HTTPS_PROXY)=/.test(line))).toEqual([]);
});

test("the launcher follows XDG_DATA_HOME, as Claude's versions folder does", () => {
  native(join(root, "data"));

  expect(update({ XDG_DATA_HOME: join(root, "data") }).code).toBe(0);
  expect(readFileSync(join(home, "env"), "utf8")).toContain(`XDG_DATA_HOME=${root}/data\n`);
});

test("a missing launcher skips the job and another launcher fails without running anything", () => {
  expect(update()).toMatchObject({ code: 0, error: "Claude Code needs its native ~/.local/bin/claude launcher for unattended updates; mise run claude:install installs it\n" });

  write(join(home, ".local/bin/claude"), '#!/bin/sh\ntouch "$HOME/called"\n', 0o755);
  expect(update()).toMatchObject({ code: 1, error: "Claude Code needs its native ~/.local/bin/claude launcher for unattended updates\n" });
  expect(existsSync(join(home, "called"))).toBe(false);
});

function checkInputs(office: string) {
  return {
    office: { dir: office, name: "test", launcher: "office" },
    machineData: join(office, "state/data/claude"),
    settings: {},
    entries: () => [],
    host: { timers: { set: () => Effect.succeed([]), clear: () => Effect.succeed([]), status: () => Effect.succeed([]) } },
    machine: fakeMachine(),
  };
}

const launcherLine = '_.path = ["{{ config_root }}/.office/packages/claude/bin"]';

test("check fails only a launcher that is there but isn't the native one", async () => {
  const office = join(root, "office");
  const inputs = checkInputs(office);
  const previous = { HOME: process.env.HOME, XDG_DATA_HOME: process.env.XDG_DATA_HOME };

  write(join(office, "mise.toml"), `[env]\n${launcherLine}\n`);
  mkdirSync(join(office, ".office/packages"), { recursive: true });
  symlinkSync(join(import.meta.dir, ".."), join(office, ".office/packages/claude"));
  Object.assign(process.env, { HOME: home, XDG_DATA_HOME: join(home, ".local/share") });

  try {
    expect(await run(claude.check!(inputs))).toEqual([]);
    write(join(home, ".local/bin/claude"), "#!/bin/sh\n", 0o755);
    expect(await run(claude.check!(inputs))).toEqual([{ level: "failed", message: "Claude Code needs its native ~/.local/bin/claude launcher for unattended updates" }]);
    rmSync(join(home, ".local/bin/claude"));
    native();
    expect(await run(claude.check!(inputs))).toEqual([]);
  } finally {
    Object.assign(process.env, previous);
  }
});

test("check warns, with the line to add, while the office's mise.toml doesn't put the launcher on PATH, and while it names the former folder", async () => {
  const office = join(root, "office");
  const previous = { HOME: process.env.HOME, XDG_DATA_HOME: process.env.XDG_DATA_HOME };
  const missing = { level: "warning" as const, message: `claude in a terminal here runs without the office's settings and session hooks; to run the package's launcher, add to the [env] of the office's mise.toml: ${launcherLine}` };
  const former = { level: "warning" as const, message: "mise.toml's _.path names {{ config_root }}/.office/claude/bin, which office no longer writes; remove it, and the .office/claude/ folder" };
  const problems = async (toml?: string) => {
    if (toml !== undefined) {
      write(join(office, "mise.toml"), toml);
    }

    return run(claude.check!(checkInputs(office)));
  };

  mkdirSync(join(office, ".office/packages"), { recursive: true });
  symlinkSync(join(import.meta.dir, ".."), join(office, ".office/packages/claude"));
  Object.assign(process.env, { HOME: home, XDG_DATA_HOME: join(home, ".local/share") });

  try {
    expect(await problems()).toEqual([missing]);
    expect(await problems("[tools]\nnode = \"26\"\n")).toEqual([missing]);
    expect(await problems("not toml [")).toEqual([missing]);
    expect(await problems('[env]\n_.path = ["{{ config_root }}/.office/claude/bin"]\n')).toEqual([former, missing]);
    expect(await problems(`[env]\n${launcherLine}\n`)).toEqual([]);
    expect(await problems('[env]\n_.path = ["{{config_root}}/packages/shell/bin", "{{config_root}}/.office/packages/claude/bin"]\n')).toEqual([]);
    expect(await problems('[env]\n_.path = "{{ config_root }}/.office/packages/claude/bin"\n')).toEqual([]);
    expect(await problems(`[env]\n_.path = ["${office}/.office/packages/claude/bin"]\n`)).toEqual([]);
  } finally {
    Object.assign(process.env, previous);
  }
});
