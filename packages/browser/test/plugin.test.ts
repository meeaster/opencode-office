import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { writeAppliedSnapshot } from "../../../src/applied-settings.ts";
import { officePlugin, replacePackage } from "../../../test/support/plugin-office.fixture.ts";
import type { Host } from "../plugin/index.ts";
import { startBrowser } from "./plugin.session.fixture.ts";
import { run } from "../../../test/support/effect.ts";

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

  await officePlugin("browser", office, { browser: { agent_browser_tools: "core", browse: false, system_chrome: false } });
  mkdirSync(generation, { recursive: true });
  writeFileSync(path, contents, { mode: 0o755 });
  writeFileSync(join(generation, "applied.json"), JSON.stringify({
    tools: { "npm:agent-browser": { version: "0.43.0", identity: sha256, names: [], bin: { "agent-browser": { path, sha256 } } } },
    highest: {},
  }));
  writeFileSync(join(office, ".office/runtime/tools.json"), JSON.stringify({ mode: "host", tools }));
  mkdirSync(bin);
  writeFileSync(shim, misleading, { mode: 0o755 });

  const child = Bun.spawn([process.execPath, "--preload", join(import.meta.dir, "../../../test/plugin-host/preload.ts"), join(import.meta.dir, "plugin.host-tools.fixture.ts"), office], {
    env: { HOME: office, PATH: bin },
    stderr: "pipe",
  });

  const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);

  expect(status, stderr).toBe(0);
  expect(readFileSync(shim, "utf8")).toBe(misleading);
});

/** The plugin started in an office that applied `packages`. */
async function started(office: string, packages: Parameters<typeof officePlugin>[2]) {
  return startBrowser(await officePlugin<Host>("browser", office, packages));
}

test("the skill follows the settings the office applied, and the package's defaults before it has any", async () => {
  const off = await started(join(scratch, "off"), { browser: { agent_browser_tools: "", browse: false, system_chrome: false } });

  expect(off.skill()).toContain("`agent-browser`: turned off");
  expect(off.skill()).toContain("`browse`: turned off");
  await off.close();

  const unpublished = await started(join(scratch, "unpublished"), { other: {} });

  // On by default: registered or not installed, depending on the machine, but not turned off.
  expect(unpublished.skill()).toContain("## This session's servers");
  expect(unpublished.skill()).not.toContain("turned off");
  await unpublished.close();
});

test("an unreadable applied settings snapshot does not undo explicit opt-outs", async () => {
  const office = join(scratch, "unreadable");
  const session = await started(office, { browser: { agent_browser_tools: "", browse: false, system_chrome: false } });

  try {
    const original = session.skill();

    expect(original).toContain("`agent-browser`: turned off");
    expect(original).toContain("`browse`: turned off");
    writeFileSync(join(office, ".office/runtime/settings.json"), "{");
    expect(session.skill()).toBe(original);
  } finally {
    await session.close();
  }
});

test("this package's applied settings reload the skill and servers, and another package's don't", async () => {
  const office = join(scratch, "settings");
  const session = await started(office, { browser: { agent_browser_tools: "core", browse: true, system_chrome: false }, design: { port: 1 } });

  try {
    // Had another package's change reloaded, its reloads would come first, with Browse still on.
    await run(writeAppliedSnapshot(office, { browser: { agent_browser_tools: "core", browse: true, system_chrome: false }, design: { port: 2 } }));
    await run(writeAppliedSnapshot(office, { browser: { agent_browser_tools: "core", browse: false, system_chrome: false }, design: { port: 2 } }));
    const reloads = [await session.reloaded(), await session.reloaded()];

    expect(reloads.map(reload => reload.domain).sort()).toEqual(["mcp", "skill"]);
    expect(reloads.every(reload => reload.skill.includes("`browse`: turned off"))).toBe(true);
    expect(session.pending()).toBe(0);
  } finally {
    await session.close();
  }
});

test("a new package set reloads changed skill text with the same settings and plugin", async () => {
  const office = join(scratch, "installed");
  const session = await started(office, { browser: { agent_browser_tools: "core", browse: true, system_chrome: false } });

  try {
    replacePackage(office, "browser", folder => appendFileSync(join(folder, "skills/browser-automation/SKILL.md"), "\nNew browser guidance.\n"));
    expect((await session.reloaded()).skill).toContain("New browser guidance.");
    expect(session.skill()).toContain("New browser guidance.");
  } finally {
    await session.close();
  }
});
