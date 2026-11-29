import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Skill } from "@opencode/plugin";
import type { SkillEditor } from "@opencode/plugin/promise/skill";

import type { AppliedSettings } from "../../../sdk/applied-settings-legacy.ts";
import { writeAppliedSnapshot } from "../../../src/applied-settings.ts";
import { officePlugin, pluginContext, replacePackage, settle, skillEditor } from "../../../test/support/plugin-office.fixture.ts";
import type browserPlugin from "../plugin/index.ts";

type Plugin = typeof browserPlugin;

const scratch = mkdtempSync(join(tmpdir(), "browser-plugin-"));

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

test("a host session takes only the activated agent-browser, ignoring a misleading PATH", async () => {
  const office = join(scratch, "host-tools");
  const bin = join(office, "misleading-bin");
  const shim = join(bin, "agent-browser");
  const misleading = "#!/bin/sh\nexit 99\n";
  const tools = join(office, "tools");
  const generation = join(tools, "generations/approved");
  const path = join(generation, "agent-browser");
  const contents = "#!/bin/sh\nexit 0\n";
  const sha256 = `sha256:${createHash("sha256").update(contents).digest("hex")}`;

  await officePlugin<Plugin>("browser", office, { browser: { agent_browser_tools: "core", browse: false, system_chrome: false } });
  mkdirSync(generation, { recursive: true });
  writeFileSync(path, contents, { mode: 0o755 });
  writeFileSync(join(generation, "applied.json"), JSON.stringify({
    tools: { "npm:agent-browser": { version: "0.43.0", identity: sha256, names: [], bin: { "agent-browser": { path, sha256 } } } },
    highest: {},
  }));
  writeFileSync(join(office, ".office/runtime/tools.json"), JSON.stringify({ mode: "host", tools }));
  mkdirSync(bin);
  writeFileSync(shim, misleading, { mode: 0o755 });

  const child = Bun.spawn([process.execPath, join(import.meta.dir, "host-tools.fixture.ts"), office], {
    env: { HOME: office, PATH: bin },
    stderr: "pipe",
  });

  const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);

  expect(status, stderr).toBe(0);
  expect(readFileSync(shim, "utf8")).toBe(misleading);
});

/** Sets the plugin up in an office, returning its skill on each load and a count of its reloads. */
async function started(office: string, packages: Record<string, AppliedSettings>) {
  const plugin = await officePlugin<Plugin>("browser", office, packages);
  let transform: ((editor: SkillEditor) => void) | undefined;
  let reloads = 0;

  const close = await plugin.setup(pluginContext({
    skill: { transform: async (callback) => ((transform = callback), { dispose: async () => {} }), reload: async () => void reloads++ },
    mcp: { transform: async () => ({ dispose: async () => {} }), reload: async () => {} },
  }));

  const skill = () => {
    let added: Skill.Info | undefined;

    transform?.(skillEditor(item => (added = item)));

    return added?.content ?? "";
  };

  return { skill, reloads: () => reloads, close };
}

test("the skill follows the settings the office applied, and the package's defaults before it has any", async () => {
  const off = await started(join(scratch, "off"), { browser: { agent_browser_tools: "", browse: false, system_chrome: false } });

  expect(off.skill()).toContain("`agent-browser`: turned off");
  expect(off.skill()).toContain("`browse`: turned off");
  off.close();

  const unpublished = await started(join(scratch, "unpublished"), { other: {} });

  // On by default: registered or not installed, depending on the machine, but not turned off.
  expect(unpublished.skill()).toContain("## This session's servers");
  expect(unpublished.skill()).not.toContain("turned off");
  unpublished.close();
});

test("an unreadable applied settings snapshot does not undo explicit opt-outs", async () => {
  const office = join(scratch, "unreadable");
  const session = await started(office, { browser: { agent_browser_tools: "", browse: false } });

  try {
    const original = session.skill();

    expect(original).toContain("`agent-browser`: turned off");
    expect(original).toContain("`browse`: turned off");
    writeFileSync(join(office, ".office/runtime/settings.json"), "{");
    expect(session.skill()).toBe(original);
  } finally {
    session.close();
  }
});

test("this package's applied settings reload the skill, and another package's don't", async () => {
  const office = join(scratch, "settings");
  const session = await started(office, { browser: { agent_browser_tools: "core", browse: true, system_chrome: false }, design: { port: 1 } });

  try {
    writeAppliedSnapshot(office, { browser: { agent_browser_tools: "core", browse: true, system_chrome: false }, design: { port: 2 } });
    await settle(() => session.reloads() > 0);
    expect(session.reloads()).toBe(0);

    writeAppliedSnapshot(office, { browser: { agent_browser_tools: "core", browse: false, system_chrome: false }, design: { port: 2 } });
    await settle(() => session.reloads() > 0);
    expect(session.reloads()).toBe(1);
    expect(session.skill()).toContain("`browse`: turned off");
  } finally {
    session.close();
  }
});

test("a new package set reloads changed skill text with the same settings and plugin", async () => {
  const office = join(scratch, "installed");
  const session = await started(office, { browser: { agent_browser_tools: "core", browse: true, system_chrome: false } });

  try {
    replacePackage(office, "browser", folder => appendFileSync(join(folder, "skills/browser-automation/SKILL.md"), "\nNew browser guidance.\n"));
    await settle(() => session.reloads() > 0);
    expect(session.reloads()).toBe(1);
    expect(session.skill()).toContain("New browser guidance.");
  } finally {
    session.close();
  }
});
