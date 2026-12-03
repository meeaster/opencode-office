import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Location, Skill } from "@opencode/plugin/effect";
import type { Mcp, Tool } from "@opencode/plugin/effect";
import type { MCPEditor } from "@opencode/plugin/effect/mcp";
import type { SessionHooks } from "@opencode/plugin/effect/session";
import type { SkillEditor } from "@opencode/plugin/effect/skill";
import type { ToolEditor } from "@opencode/plugin/effect/tool";
import { Effect, Schema } from "effect";

import { writeAppliedSnapshot } from "../../../src/applied-settings.ts";
import { effectPluginContext, hookHandler, mcpEditor, officePlugin, promptEvent, startPlugin } from "../../../test/support/plugin-office.fixture.ts";
import { officeInstructions } from "../plugin/instructions.ts";
import { run } from "../../../test/support/effect.ts";

let dir: string;
let office: string;
let close: (() => Promise<void>) | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "office-plugin-"));
  office = join(dir, "office");
  mkdirSync(office);
});

afterEach(async () => {
  await close?.();
  close = undefined;
  rmSync(dir, { recursive: true, force: true });
});

const skill = (id: string, path: string) => Schema.decodeUnknownSync(Skill.Info)({ id, name: id, description: id, path, content: "" });

const toolEditor = (add: (info: Tool.Info) => void): ToolEditor => ({ add, list: () => [], get: () => undefined, namespace: () => {}, update: () => {}, remove: () => {} });

/** The office plugin started with fake domains that apply skill transforms in registration order, as OpenCode does. */
async function started(settings: { ignore_claude_synced_skills: boolean; ignore_skill_folders: Array<string> }) {
  const plugin = await officePlugin("office", office, { office: settings });
  const transforms: Array<(editor: SkillEditor) => void> = [];
  const registrations: Array<() => void> = [];
  const reloads: Array<() => void> = [];
  const mcpReloads: Array<() => void> = [];
  const prompts: Array<(events: Partial<SessionHooks>) => Effect.Effect<void>> = [];
  const puts: Array<{ key: string; value: unknown }> = [];
  const tools: Array<Tool.Info> = [];
  const servers = new Map<string, Mcp.ServerConfig>();
  let mcp: ((editor: MCPEditor) => void) | undefined;
  const location = Schema.decodeUnknownSync(Location.PublicRef)({ directory: office });

  const load = () => {
    const skills = new Map<string, Skill.Info>();
    const editor: SkillEditor = {
      add: added => { skills.set(added.id, added); },
      remove: id => { skills.delete(id); },
      get: id => skills.get(id),
      list: () => [...skills.values()],
      update: () => {},
    };

    for (const transform of [...transforms]) {
      transform(editor);
    }

    return skills;
  };

  const next = (waiting: Array<() => void>) => new Promise<void>(resolve => waiting.push(resolve));

  close = await startPlugin(plugin, effectPluginContext({
    location,
    skill: {
      transform: callback => Effect.sync(() => {
        transforms.push(callback);
        registrations.splice(0).forEach(resolve => resolve());

        return { dispose: Effect.sync(() => void transforms.splice(transforms.indexOf(callback), 1)) };
      }),
      list: () => Effect.sync(() => ({ data: [...load().values()], location })),
      reload: () => Effect.sync(() => reloads.splice(0).forEach(resolve => resolve())),
    },
    session: {
      hook: (name, handler) => Effect.sync(() => (prompts.push(hookHandler(name, handler)), { dispose: Effect.void })),
      instructions: { entry: { list: () => Effect.succeed([]), put: entry => Effect.sync(() => void puts.push({ key: entry.key, value: entry.value })), remove: () => Effect.void } },
      compact: () => Effect.die("not called"),
    },
    tool: { transform: callback => Effect.sync(() => (callback(toolEditor(info => void tools.push(info))), { dispose: Effect.void })) },
    mcp: {
      transform: callback => Effect.sync(() => ((mcp = callback), { dispose: Effect.void })),
      reload: () => Effect.sync(() => mcpReloads.splice(0).forEach(resolve => resolve())),
    },
  }));

  return {
    transforms,
    load,
    registered: () => next(registrations),
    reloaded: () => next(reloads),
    mcpReloaded: () => next(mcpReloads),
    prompt: (sessionID: string) => Effect.runPromise(Effect.forEach(prompts, hook => hook({ prompt: promptEvent(sessionID) }), { discard: true })),
    puts,
    tools,
    servers: () => {
      servers.clear();
      mcp?.(mcpEditor((name, config) => void servers.set(name, config)));

      return servers;
    },
  };
}

test("skills in the ignored folders are removed after a load, even ones a later transform adds, and the folders follow a sync", async () => {
  const synced = join(dir, "synced");
  const other = join(dir, "other");
  const plugin = await started({ ignore_claude_synced_skills: false, ignore_skill_folders: [synced] });

  expect(plugin.load().has("opencode-plugin")).toBe(true);

  // OpenCode reads the global skill folders in a transform registered after the plugin's.
  plugin.transforms.push(editor => {
    editor.add(skill("docx", join(synced, "bucket/docx/SKILL.md")));
    editor.add(skill("mine", join(other, "mine/SKILL.md")));
  });

  const registered = plugin.registered();

  expect(plugin.load().has("docx")).toBe(true);
  await registered;
  expect([...plugin.load().keys()]).toContain("mine");
  expect(plugin.load().has("docx")).toBe(false);

  const reloaded = plugin.reloaded();

  await run(writeAppliedSnapshot(office, { office: { ignore_claude_synced_skills: false, ignore_skill_folders: [other] } }));
  await reloaded;
  expect(plugin.load().has("docx")).toBe(true);
  expect(plugin.load().has("mine")).toBe(false);
});

test("a session gets the office's guidance once while it is unchanged and the compact_session tool", async () => {
  const plugin = await started({ ignore_claude_synced_skills: true, ignore_skill_folders: [] });

  await plugin.prompt("ses_one");
  await plugin.prompt("ses_one");

  expect(plugin.puts).toEqual([{ key: "office", value: await Effect.runPromise(officeInstructions(office)) }]);
  expect(plugin.tools.map(tool => [tool.name, tool.options])).toEqual([["compact_session", { codemode: false }]]);
});

test("the office's Executor is served once up has written its address, with the key office executor token gives; a new key reloads the servers, and a key office can't give removes it", async () => {
  const bin = join(dir, "bin");
  const key = join(dir, "key");
  const address = join(office, ".opencode/office-executor.url");
  const path = process.env.PATH;

  // A stand-in for the `office` on the server's PATH, which prints the key's bytes as they are.
  mkdirSync(bin);
  writeFileSync(join(bin, "office"), `#!/bin/sh\n[ "$1 $2 $3 $4" = "--office ${office} executor token" ] || exit 0\n[ -f ${key} ] && exec cat ${key}\necho "office: no Executor token" >&2\nexit 1\n`, { mode: 0o755 });
  writeFileSync(key, "first key");
  process.env.PATH = `${bin}:${path}`;

  try {
    const plugin = await started({ ignore_claude_synced_skills: true, ignore_skill_folders: [] });
    const served = (bearer: string): Mcp.ServerConfig => ({ type: "remote", url: "http://127.0.0.1:49375/mcp?elicitation_mode=browser", oauth: false, headers: { Authorization: `Bearer ${bearer}` } });

    expect(plugin.servers().size).toBe(0);

    let reloaded = plugin.mcpReloaded();
    writeFileSync(address, "http://127.0.0.1:49375\n");
    await reloaded;
    expect(plugin.servers().get("office-executor")).toEqual(served("first key"));

    // Saving a key writes the address again.
    reloaded = plugin.mcpReloaded();
    writeFileSync(key, "second key");
    writeFileSync(address, "http://127.0.0.1:49375\n");
    await reloaded;
    expect(plugin.servers().get("office-executor")).toEqual(served("second key"));

    reloaded = plugin.mcpReloaded();
    rmSync(key);
    writeFileSync(address, "http://127.0.0.1:49375\n");
    await reloaded;
    expect(plugin.servers().size).toBe(0);
  } finally {
    process.env.PATH = path;
  }
});
