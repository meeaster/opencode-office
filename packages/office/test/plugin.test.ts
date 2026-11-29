import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Location, Mcp, Plugin, Skill, Tool } from "@opencode/plugin/effect";
import type { MCPEditor } from "@opencode/plugin/effect/mcp";
import type { SessionHooks } from "@opencode/plugin/effect/session";
import type { SkillEditor } from "@opencode/plugin/effect/skill";
import type { ToolEditor } from "@opencode/plugin/effect/tool";
import { Effect } from "effect";

import { writeAppliedSnapshot } from "../../../src/applied-settings.ts";
import { effectPluginContext, officePlugin, startPlugin } from "../../../test/support/plugin-office.fixture.ts";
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

const skill = (id: string, path: string) => ({ id, name: id, description: id, path, content: "" }) as Skill.Info;

/** The office plugin started with fake domains that apply skill transforms in registration order, as OpenCode does. */
async function started(settings: { ignore_claude_synced_skills: boolean; ignore_skill_folders: string[] }) {
  const plugin = await officePlugin<Plugin.Plugin>("office", office, { office: settings });
  const transforms: ((editor: SkillEditor) => void)[] = [];
  const registrations: (() => void)[] = [];
  const reloads: (() => void)[] = [];
  const prompts: ((event: SessionHooks["prompt"]) => Effect.Effect<void>)[] = [];
  const puts: { key: string; value: unknown }[] = [];
  const tools: Tool.Info[] = [];
  const servers = new Map<string, Mcp.ServerConfig>();
  let mcp: ((editor: MCPEditor) => void) | undefined;
  // SAFETY: The fixture creates an absolute directory, the only location field the plugin uses.
  const location = { directory: office } as Location.Info;

  const load = () => {
    const skills = new Map<string, Skill.Info>();
    const editor: SkillEditor = {
      add: added => { skills.set(added.id, added); },
      remove: id => { skills.delete(id); },
      get: id => skills.get(id),
      list: () => [...skills.values()],
      update: () => {},
    };

    for (const transform of [...transforms]) transform(editor);

    return skills;
  };

  const next = (waiting: (() => void)[]) => new Promise<void>(resolve => waiting.push(resolve));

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
      hook: (_name, handler) => Effect.sync(() => (prompts.push(handler as (event: SessionHooks["prompt"]) => Effect.Effect<void>), { dispose: Effect.void })),
      instructions: { entry: { list: () => Effect.succeed([]), put: entry => Effect.sync(() => void puts.push({ key: entry.key, value: entry.value })), remove: () => Effect.void } },
      compact: () => Effect.die("not called"),
    },
    tool: { transform: callback => Effect.sync(() => (callback({ add: (info: Tool.Info) => void tools.push(info) } as ToolEditor), { dispose: Effect.void })) },
    mcp: { transform: callback => Effect.sync(() => ((mcp = callback), { dispose: Effect.void })) },
  }));

  return {
    transforms,
    load,
    registered: () => next(registrations),
    reloaded: () => next(reloads),
    prompt: (sessionID: string) => Effect.runPromise(Effect.forEach(prompts, hook => hook({ sessionID } as SessionHooks["prompt"]), { discard: true })),
    puts,
    tools,
    servers: () => {
      servers.clear();
      mcp?.({ set: (name: string, config: Mcp.ServerConfig) => void servers.set(name, config) } as MCPEditor);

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

test("a session gets the office's guidance once while it is unchanged, the compact_session tool, and the office's Executor once up has written its address", async () => {
  const plugin = await started({ ignore_claude_synced_skills: true, ignore_skill_folders: [] });

  await plugin.prompt("ses_one");
  await plugin.prompt("ses_one");

  // No `office` on the test's PATH, so packages add no text.
  expect(plugin.puts).toEqual([{ key: "office", value: await Effect.runPromise(officeInstructions(office)) }]);
  expect(plugin.tools.map(tool => [tool.name, tool.options])).toEqual([["compact_session", { codemode: false }]]);
  expect(plugin.servers().size).toBe(0);

  mkdirSync(join(office, ".opencode"), { recursive: true });
  writeFileSync(join(office, ".opencode/office-executor.url"), "http://127.0.0.1:49375\n");
  writeFileSync(join(office, ".opencode/office-executor.token"), "key\n");
  expect(plugin.servers().get("office-executor")).toEqual({ type: "remote", url: "http://127.0.0.1:49375/mcp?elicitation_mode=browser", oauth: false, headers: { Authorization: "Bearer key" } });
});
