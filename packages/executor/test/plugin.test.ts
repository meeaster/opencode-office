import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Location } from "@opencode/plugin/effect";
import type { Mcp, Skill } from "@opencode/plugin/effect";
import type { MCPEditor } from "@opencode/plugin/effect/mcp";
import type { SessionHooks } from "@opencode/plugin/effect/session";
import type { SkillEditor } from "@opencode/plugin/effect/skill";
import { Effect, Schema } from "effect";

import { writeAppliedSnapshot } from "../../../src/applied-settings.ts";
import { run } from "../../../test/support/effect.ts";
import { hookHandler, mcpEditor, officePlugin, promptEvent, skillEditor, startPlugin } from "../../../test/support/plugin-office.fixture.ts";
import type { Host } from "../plugin/index.ts";

let dir: string;
let office: string;
let close: (() => Promise<void>) | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "executor-plugin-"));
  office = join(dir, "office");
  mkdirSync(office);
});

afterEach(async () => {
  await close?.();
  close = undefined;
  rmSync(dir, { recursive: true, force: true });
});

function write(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

const next = (waiting: Array<() => void>) => new Promise<void>(resolve => {
  waiting.push(resolve);
});

/** The executor plugin, delivered to the office with these catalog apps, started with fake domains. */
async function started(catalogApps: Array<string>) {
  const plugin = await officePlugin<Host>("executor", office, { executor: { catalog_apps: catalogApps } });
  const prompts: Array<(events: Partial<SessionHooks>) => Effect.Effect<void>> = [];
  const changes: Array<[string, string | undefined]> = [];
  const skills: Array<(editor: SkillEditor) => void> = [];
  const mcpReloads: Array<() => void> = [];
  let mcp: ((editor: MCPEditor) => void) | undefined;

  close = await startPlugin(plugin, {
    location: Schema.decodeUnknownSync(Location.PublicRef)({ directory: office }),
    skill: { transform: callback => Effect.sync(() => (skills.push(callback), { dispose: Effect.void })) },
    mcp: {
      transform: callback => Effect.sync(() => ((mcp = callback), { dispose: Effect.void })),
      reload: () => Effect.sync(() => mcpReloads.splice(0).forEach(resolve => resolve())),
    },
    session: {
      hook: (name, callback) => Effect.sync(() => (prompts.push(hookHandler(name, callback)), { dispose: Effect.void })),
      instructions: { entry: {
        list: () => Effect.succeed([]),
        put: input => Effect.sync(() => { changes.push([input.key, String(input.value)]); }),
        remove: input => Effect.sync(() => { changes.push([input.key, undefined]); }),
      } },
    },
  });

  return {
    changes,
    prompt: (sessionID: string) => Effect.runPromise(Effect.forEach(prompts, hook => hook({ prompt: promptEvent(sessionID) }), { discard: true })),
    skills: () => {
      const added: Array<Skill.Info> = [];

      skills.forEach(transform => transform(skillEditor(skill => void added.push(skill))));

      return added;
    },
    mcpReloaded: () => next(mcpReloads),
    servers: () => {
      const servers = new Map<string, Mcp.ServerConfig>();

      mcp?.(mcpEditor((name, config) => void servers.set(name, config)));

      return servers;
    },
  };
}

test("the plugin attaches the office's Executor apps as the executor entry, from the applied catalog apps, the office's own apps and the last sync's record, and changes it only when they change", async () => {
  write(join(office, "executor-apps/assistant/package.json"), '{"description":"Briefs and reports."}');
  write(join(office, ".office/executor/contributed.json"), '[{"slug":"widget","owner":"demo","description":"Widget"}]\n');

  const plugin = await started(["github"]);

  await plugin.prompt("ses_1");
  await plugin.prompt("ses_1");
  expect(plugin.changes).toEqual([["executor", [
    "# Executor apps",
    "",
    "Use `office-executor` by app name. Check availability with `office apps check`. Manage catalog selections in `office.executor.catalogApps` in the configuration flake.",
    "",
    "- `github` (catalog)",
    "- `executor-apps/assistant/`: Briefs and reports.",
    "- `widget` (package demo): Widget",
  ].join("\n")]]);

  await run(writeAppliedSnapshot(office, { executor: { catalog_apps: ["github", "linear"] } }));
  await plugin.prompt("ses_1");
  expect(plugin.changes[1]?.[1]).toContain("- `linear` (catalog)");

  await run(writeAppliedSnapshot(office, { executor: { catalog_apps: ["whoop"], catalog_only_context: true } }));
  await plugin.prompt("ses_catalog");
  expect(plugin.changes.pop()?.[1]?.split("\n").filter(line => line.startsWith("- "))).toEqual(["- `whoop` (catalog)"]);

  // An office with no apps at all has nothing to say.
  rmSync(join(office, "executor-apps"), { recursive: true });
  rmSync(join(office, ".office/executor"), { recursive: true });
  await run(writeAppliedSnapshot(office, { executor: { catalog_apps: [] } }));
  await plugin.prompt("ses_1");
  expect(plugin.changes[2]).toEqual(["executor", undefined]);

  // The package deselected while OpenCode runs: its entry goes on the next prompt.
  await run(writeAppliedSnapshot(office, { executor: { catalog_apps: ["github"] } }));
  await plugin.prompt("ses_1");
  expect(plugin.changes[3]?.[1]).toContain("- `github` (catalog)");
  await run(writeAppliedSnapshot(office, { office: {} }));
  await plugin.prompt("ses_1");
  expect(plugin.changes[4]).toEqual(["executor", undefined]);
});

test("the live MCP server follows pointer creation, key replacement, address changes and removal", async () => {
  const envFile = join(dir, "office-executor.env");
  const address = join(office, ".office/executor/connection.json");
  const publish = (port: number) => write(address, JSON.stringify({ url: `http://localhost:${port}`, envFile }));
  const plugin = await started([]);
  expect(plugin.servers().size).toBe(0);
  expect(plugin.skills().map(skill => String(skill.id))).toEqual(["executor"]);
  await plugin.prompt("ses_1");
  expect(plugin.changes).toEqual([]);

  writeFileSync(envFile, "EXECUTOR_TOKEN=first=key\n", { mode: 0o600 });
  let reloaded = plugin.mcpReloaded();
  publish(49_375);
  await reloaded;
  expect(plugin.servers().get("office-executor")).toEqual({
    type: "remote", url: "http://localhost:49375/mcp?elicitation_mode=browser", oauth: false, headers: { Authorization: "Bearer first=key" },
  });

  reloaded = plugin.mcpReloaded();
  writeFileSync(envFile, "EXECUTOR_TOKEN=second\n");
  await reloaded;
  expect(plugin.servers().get("office-executor")).toMatchObject({ headers: { Authorization: "Bearer second" } });

  reloaded = plugin.mcpReloaded();
  publish(49_376);
  await reloaded;
  expect(plugin.servers().get("office-executor")).toMatchObject({ url: "http://localhost:49376/mcp?elicitation_mode=browser" });

  reloaded = plugin.mcpReloaded();
  rmSync(envFile);
  await reloaded;
  expect(plugin.servers().size).toBe(0);
});
