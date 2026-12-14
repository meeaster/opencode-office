import { Result, Schema } from "effect";
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { loadSelection, Office, replayDeclaration } from "../../sdk/selection.ts";
import { project } from "../../src/features/mise-integration/projection.ts";
import { typedInventory } from "../../src/loader/definitions/inventory.ts";
import type { InstalledPackage, InstalledPackages } from "../../src/loader/definitions/inventory.ts";
import { registerPackages } from "../../src/loader/definitions/registration.ts";
import { defaultOffSetting } from "../../src/loader/sources/manifest-schema.ts";
import { OfficeConfig } from "../../src/schema.ts";
import type { SettingValue } from "../../src/schema.ts";
import { toolPath } from "../../src/tool.ts";
import { run } from "../support/effect.ts";
import { loadOffice } from "../../src/office.ts";

const office = mkdtempSync(join(tmpdir(), "office-builtin-settings-"));

afterAll(() => rmSync(office, { recursive: true, force: true }));

async function read(name: string, settings: Record<string, SettingValue>): Promise<InstalledPackage> {
  const path = toolPath(`packages/${name}/declaration.ts`);
  const selection = await loadSelection(async () => ({
    default: Office.define({ name: "t" }, replayDeclaration(pathToFileURL(path).href, await import(path), settings)),
  }));
  const config = Schema.decodeUnknownSync(OfficeConfig)({ name: "t", packages: [{ name, settings }] });
  const host = await run(loadOffice(office, config));
  const { inventory } = await run(typedInventory(host, selection.packages, [{ name: "@office/core", folder: toolPath("packages") }]));
  return inventory.installed[0];
}

async function additions(item: InstalledPackage) {
  const inventory: InstalledPackages = { installed: [item], selected: new Set([item.entry.name]), unread: new Set(), problems: [], invalidSettings: [], definitions: new Map() };
  const [setUp] = await run(registerPackages({ dir: office }, inventory, (_name, cause) => { throw cause; }));

  return setUp.registered.additions;
}

const addedValues = async (pkg: InstalledPackage) => (await additions(pkg)).flatMap(row => row.id === "opencode.plugins" ? [] : [row.value]);

test("aws: alone only the AWS CLI; SAM, CDK and the emulator each add their own", async () => {
  const alone = await read("aws", {});

  expect(alone.settings).toEqual({ sam: false, cdk: false, emulator: false, port: 4566, ui_port: 4500, storage: "memory", source_reference: true });
  expect(alone.manifest.servicesSetting).toBe("emulator");
  expect(await additions(alone)).toMatchObject([{ id: "tools.requirements", value: { name: "aws-cli", minimum: "2.40.4", bin: ["aws"] } }]);
  expect(await addedValues(await read("aws", { sam: true }))).toMatchObject([{ name: "aws-cli" }, { name: "aws-sam-cli", minimum: "1.175.0", bin: ["sam"] }]);
  expect(await addedValues(await read("aws", { cdk: true }))).toMatchObject([{ name: "aws-cli" }, { name: "npm:aws-cdk", minimum: "2.1150.0", bin: ["cdk"] }]);

  // The emulator brings its plugin, which registers the floci skill, and Floci's source unless turned off.
  const emulator = await read("aws", { emulator: true, port: 4600, ui_port: 4501, storage: "persistent" });
  expect((await additions(emulator)).map(row => row.id)).toEqual(["tools.requirements", "opencode.plugins", "references"]);
  expect(await addedValues(emulator)).toMatchObject([{ name: "aws-cli" }, { name: "floci" }]);
  expect(await addedValues(await read("aws", { emulator: true, source_reference: false }))).toMatchObject([{ name: "aws-cli" }]);
});

test("browser: tool profiles, Browse off and system Chrome on; its recipe's setting defaults to off", async () => {
  const item = await read("browser", { agent_browser_tools: "core,network,debug", browse: false, system_chrome: true, deadbolt: true });

  expect(item.settings).toEqual({ agent_browser_tools: "core,network,debug", browse: false, system_chrome: true, deadbolt: true });
  expect((await read("browser", {})).settings).toEqual({ agent_browser_tools: "core", browse: true, system_chrome: false, deadbolt: false });
  expect(defaultOffSetting(item.manifest.settings, "system_chrome")).toBe(true);
  const added = await additions(item);

  // The contributed recipe passes the default-off rule as sync projects it.
  expect(Result.getOrThrow(project(item, added)).system?.setting).toBe("system_chrome");
  // Projection reads claims without changing the definition.
});

test("office: more ignored skill folders, and the Claude app's synced skills loaded", async () => {
  expect((await read("office", { ignore_skill_folders: ["~/.agents/skills/unwanted"], ignore_claude_synced_skills: false })).settings).toEqual({ ignore_skill_folders: ["~/.agents/skills/unwanted"], ignore_claude_synced_skills: false });
  expect((await read("office", {})).settings).toEqual({ ignore_claude_synced_skills: true, ignore_skill_folders: [] });
});

test("design: a port, an address and the Executor app with OAuth off", async () => {
  expect((await read("design", { port: 41_462, url: "https://doop.example.ts.net", executor_app: true, oauth: false })).settings).toEqual({ port: 41_462, url: "https://doop.example.ts.net", executor_app: true, oauth: false });
  expect((await read("design", {})).settings).toEqual({ port: 41_441, url: "", executor_app: false, oauth: true });
});

test("github: the Executor app alone, read-only, without act; the direct route and act are on by default", async () => {
  expect((await read("github", { opencode_mcp: false, executor_app: true, readonly: true, act: false })).settings).toEqual({ opencode_mcp: false, executor_app: true, readonly: true, act: false });
  expect((await read("github", {})).settings).toEqual({ opencode_mcp: true, executor_app: false, readonly: false, act: true });
});

test("artifact-share: the site's address is required; a title and theme replace the defaults", async () => {
  expect((await read("artifact-share", { url: "https://owner.github.io/site", title: "Notes", theme: "dracula" })).settings).toEqual({ url: "https://owner.github.io/site", title: "Notes", theme: "dracula" });
  expect((await read("artifact-share", { url: "https://owner.github.io/site" })).settings).toEqual({ url: "https://owner.github.io/site", title: "Artifacts", theme: "paper" });
  expect(read("artifact-share", {})).rejects.toThrow('Missing key\n  at ["url"]');
});

test("claude and codex: no settings; Bun, the vendor's installer for the launcher and a daily update", async () => {
  for (const [name, description] of [["claude", "Claude Code"], ["codex", "Codex"]] as const) {
    const item = await read(name, {});

    expect(item.settings).toEqual({});
    expect((await additions(item)).map(row => [row.id, row.value])).toEqual([
      ["tools.requirements", expect.objectContaining({ name: "bun", minimum: "1.4.4", bin: ["bun"] })],
      ["mise-integration.installs", expect.objectContaining({ name: "install", destination: `~/.local/bin/${name}`, ready: `~/.local/bin/${name}`, executable: true, script: "scripts/install.ts", description })],
      ["cron.jobs", expect.objectContaining({ name: "update", schedule: "30 7 * * *", script: "scripts/update.sh" })],
    ]);
  }
});

test("opencode registers its native installer and daily upgrade", async () => {
  const item = await read("opencode", {});
  const rows = (await additions(item)).map(row => [row.id, row.value]);

  expect(rows).toContainEqual(["tools.requirements", expect.objectContaining({ name: "bun", minimum: "1.4.4", bin: ["bun"] })]);
  expect(rows).toContainEqual(["mise-integration.installs", expect.objectContaining({ name: "install", destination: "~/.opencode/bin/opencode", ready: "~/.opencode/bin/opencode", executable: true, script: "scripts/install.ts", description: "OpenCode" })]);
  expect(rows).toContainEqual(["cron.jobs", expect.objectContaining({ name: "upgrade", schedule: "30 7 * * *", script: "scripts/upgrade.sh" })]);
});

test("references: the office's own entries, none by default; a wrong one is named", async () => {
  const entries = [{ name: "opencode", url: "https://github.com/anomalyco/opencode.git", ref: "dev", description: "OpenCode's source" }];

  expect((await read("references", { entries })).settings).toEqual({ entries });
  expect((await read("references", {})).settings).toEqual({ entries: [] });
  expect(read("references", { entries: [{ name: "Docs", url: "u" }] })).rejects.toThrow('must be lowercase letters, digits and dashes, starting with a letter or digit\n  at ["entries"][0]["name"]');
  expect(read("references", { entries: [{ name: "docs", url: "u", branch: "main" }] })).rejects.toThrow('is not a field; use name, url, ref and description\n  at ["entries"][0]["branch"]');
});

test("knowledge, mise-integration, claude and codex accept no settings", async () => {
  for (const name of ["knowledge", "mise-integration", "claude", "codex"]) {
    expect((await read(name, {})).settings).toEqual({});
    expect(read(name, { extra: true })).rejects.toThrow(/takes no arguments|Expected no excess property\s+at \["extra"\]/);
  }
});

test("cron: the office's own jobs and overrides of packages' jobs; a wrong shape is refused by the schema", async () => {
  const settings = {
    jobs: { heartbeat: { schedule: "@hourly", script: "scripts/heartbeat.sh" } },
    overrides: { "package.office.upgrade-tools": { enabled: false }, "package.references.update": { schedule: "0 5 * * *" } },
  };

  expect((await read("cron", settings)).settings).toEqual(settings);
  expect((await read("cron", {})).settings).toEqual({});

  for (const [wrong, message] of [
    [{ jobs: { heartbeat: { schedule: "@hourly" } } }, 'Missing key'],
    [{ jobs: { heartbeat: { schedule: "@hourly", script: "../outside.sh" } } }, 'Expected a string matching the RegExp'],
    [{ jobs: { heartbeat: { schedule: "@hourly\n* * * * *", script: "a.sh" } } }, 'Expected a string matching the RegExp'],
    [{ jobs: { Heartbeat: { schedule: "@hourly", script: "a.sh" } } }, 'Expected a string matching the RegExp'],
    [{ jobs: { constructor: { schedule: "@hourly", script: "a.sh" } } }, 'must not be constructor, prototype or __proto__'],
    [{ overrides: { "package.office.upgrade-tools": { when: "host" } } }, 'Expected no excess property'],
    [{ overrides: { "package.office.upgrade-tools": { enabled: "no" } } }, 'Expected boolean'],
    [{ heartbeat: {} }, 'Expected no excess property'],
  ] as const) {
    expect(read("cron", wrong)).rejects.toThrow(message);
  }
});
