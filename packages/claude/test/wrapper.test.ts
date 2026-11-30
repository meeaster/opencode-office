import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const source = join(import.meta.dir, "..");
let root: string;
let delivered: string;
let bin: string;
let launcher: string;
let settings: string;
let plugin: string;

// The package as an office holds it: <office>/.office/packages/claude, its launcher executable.
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "office claude ")));
  delivered = join(root, ".office/packages/claude");
  cpSync(source, delivered, { recursive: true, filter: path => !path.startsWith(join(source, "test")) });
  bin = join(delivered, "bin");
  launcher = join(bin, "claude");
  settings = join(delivered, "settings.json");
  plugin = join(delivered, "claude-plugin");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function fakeNative(folder: string): string {
  mkdirSync(folder);

  const path = join(folder, "claude");

  writeFileSync(path, '#!/bin/bash\nprintf "%s\\0" "$PWD" "$CLAUDE_CONFIG_DIR" "${CLAUDE_CODE_PLUGIN_DIRS-unset}" "$@"\nexit 42\n', { mode: 0o755 });

  return path;
}

function launch(path: string[], args: string[], env: Record<string, string> = {}, cwd = root) {
  return spawnSync("claude", args, {
    cwd,
    encoding: "utf8",
    env: { PATH: [...path, "/usr/bin", "/bin"].join(":"), HOME: root, CLAUDE_CONFIG_DIR: "custom profile", ...env },
    timeout: 2000,
  });
}

test("the settings ask Claude Code's built-in plugin for CLAUDE.md and AGENTS.md", () => {
  expect(JSON.parse(readFileSync(settings, "utf8"))).toEqual({
    pluginConfigs: { "cc-plugin-agents-md@builtin": { options: { instructionFiles: "claude-md-and-agents-md" } } },
  });
});

test("launcher forwards cwd, environment, arguments and status, skipping copies on PATH, and adds its settings and plugin only inside the office", () => {
  const alias = join(root, "alias bin");
  const native = join(root, "native bin");
  const nested = join(root, "repos/app");

  mkdirSync(alias);
  mkdirSync(nested, { recursive: true });
  symlinkSync(launcher, join(alias, "claude"));
  fakeNative(native);

  const args = ["-p", "", "with spaces", "--", "--settings=dangling"];
  const result = launch([bin, alias, bin, native], args);

  expect(result.status).toBe(42);
  expect(result.stdout.split("\0")).toEqual([root, "custom profile", plugin, "--settings", settings, ...args, ""]);
  expect(launch([bin, native], args, {}, nested).stdout.split("\0")).toEqual([nested, "custom profile", plugin, "--settings", settings, ...args, ""]);

  for (const args of [["-p", "--settings", "local settings.json"], ["--settings={}", "-p"]]) {
    const explicit = launch([bin, native], args);

    expect(explicit.status).toBe(42);
    expect(explicit.stdout.split("\0")).toEqual([root, "custom profile", plugin, ...args, ""]);
  }

  const outside = launch([bin, native], args, {}, tmpdir());

  expect(outside.status).toBe(42);
  expect(outside.stdout.split("\0").slice(2)).toEqual(["unset", ...args, ""]);
});

test("launcher keeps the owner's plugin directories and adds its own once", () => {
  const native = join(root, "native bin");

  fakeNative(native);

  expect(launch([bin, native], [], { CLAUDE_CODE_PLUGIN_DIRS: "/owner/plugin" }).stdout.split("\0")[2]).toBe(`/owner/plugin:${plugin}`);
  expect(launch([bin, native], [], { CLAUDE_CODE_PLUGIN_DIRS: `${plugin}:/owner/plugin` }).stdout.split("\0")[2]).toBe(`${plugin}:/owner/plugin`);
});

test("launcher skips another office's launcher on PATH", () => {
  const other = join(root, "other office/.office/packages/claude");
  const native = join(root, "native bin");

  cpSync(delivered, other, { recursive: true });
  fakeNative(native);

  const result = launch([bin, join(other, "bin"), native], ["-p"]);

  expect(result.status).toBe(42);
  expect(result.stdout.split("\0")).toEqual([root, "custom profile", plugin, "--settings", settings, "-p", ""]);
});

test("launcher resolves mise shims and falls back to native when the shim is stale", () => {
  const shims = join(root, "custom shims");
  const tools = join(root, "mise bin");
  const fallback = join(root, "native bin");
  const selected = fakeNative(join(root, "mise managed claude"));

  mkdirSync(shims);
  mkdirSync(tools);
  fakeNative(fallback);
  writeFileSync(join(tools, "mise"), '#!/bin/bash\n[[ $* == "which claude" && -n $SELECTED ]] || exit 1\nprintf "%s\\n" "$SELECTED"\n', { mode: 0o755 });
  symlinkSync(join(tools, "mise"), join(shims, "claude"));

  const resolved = launch([bin, shims, tools], [], { SELECTED: selected });
  const stale = launch([bin, shims, tools, fallback], [], { MISE_SHIMS_DIR: shims });

  expect(resolved.status).toBe(42);
  expect(stale.status).toBe(42);
  expect(stale.stdout).toBe(resolved.stdout);

  const missing = spawnSync(launcher, [], {
    encoding: "utf8",
    env: { HOME: root, PATH: bin },
    timeout: 2000,
  });

  expect(missing.status).toBe(127);
  expect(missing.stderr).toContain("no Claude Code executable found on PATH");
});

test("the plugin's SessionStart hooks print the office package's session scope and the office's package text", () => {
  const office = join(root, ".office/packages/office");
  const tools = join(root, "tools");
  const hooks = JSON.parse(readFileSync(join(plugin, "hooks/hooks.json"), "utf8")).hooks.SessionStart[0].hooks as { command: string }[];

  cpSync(join(source, "../office/session-scope.txt"), join(office, "session-scope.txt"));
  mkdirSync(tools);
  writeFileSync(join(tools, "office"), '#!/bin/sh\nprintf "package text from %s\\n" "$*"\n', { mode: 0o755 });

  const output = hooks.map(({ command }) => spawnSync("/bin/sh", ["-c", command], {
    cwd: tmpdir(),
    encoding: "utf8",
    env: { CLAUDE_PLUGIN_ROOT: plugin, PATH: `${tools}:/usr/bin:/bin` },
    timeout: 2000,
  }));

  expect(output.map(result => result.status)).toEqual([0, 0]);
  expect(output[0]?.stdout).toBe(readFileSync(join(source, "../office/session-scope.txt"), "utf8"));
  expect(output[1]?.stdout).toBe(`package text from --office ${root} instructions --packages\n`);

  const without = spawnSync("/bin/sh", [join(plugin, "hooks/package-text.sh")], { encoding: "utf8", env: { CLAUDE_PLUGIN_ROOT: plugin, PATH: "/usr/bin:/bin" }, timeout: 2000 });

  expect(without.status).toBe(0);
  expect(without.stderr).toBe("office: no office on PATH, so this session gets no package text\n");
});
