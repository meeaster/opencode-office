import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Location, Skill } from "@opencode/plugin/effect";
import type { Tool } from "@opencode/plugin/effect";
import type { SessionHooks } from "@opencode/plugin/effect/session";
import type { SkillEditor } from "@opencode/plugin/effect/skill";
import type { ToolEditor } from "@opencode/plugin/effect/tool";
import { Effect, Schema } from "effect";

import { hookHandler, officePlugin, promptEvent, startPlugin } from "../../../test/support/plugin-office.fixture.ts";
import type { Host } from "../plugin/index.ts";
import { officeInstructions } from "../plugin/instructions.ts";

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

const next = (waiting: Array<() => void>) => new Promise<void>(resolve => {
  waiting.push(resolve);
});

/** The office plugin started with fake domains that apply skill transforms in registration order, as OpenCode does; it gets no MCP domain. */
async function started(settings: { ignore_claude_synced_skills: boolean; ignore_skill_folders: Array<string> }) {
  const digest = "a".repeat(64);
  const plugin = await officePlugin<Host>("office", office, { office: settings }, digest);
  const transforms: Array<(editor: SkillEditor) => void> = [];
  const registrations: Array<() => void> = [];
  const prompts: Array<(events: Partial<SessionHooks>) => Effect.Effect<void>> = [];
  const puts: Array<{ key: string; value: unknown }> = [];
  const tools: Array<Tool.Info> = [];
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

    for (const transform of transforms) {
      transform(editor);
    }

    return skills;
  };

  close = await startPlugin(plugin, {
    location,
    skill: {
      transform: callback => Effect.sync(() => {
        transforms.push(callback);
        registrations.splice(0).forEach(resolve => resolve());

        return { dispose: Effect.sync(() => void transforms.splice(transforms.indexOf(callback), 1)) };
      }),
      list: () => Effect.sync(() => ({ data: [...load().values()], location })),
    },
    session: {
      hook: (name, handler) => Effect.sync(() => (prompts.push(hookHandler(name, handler)), { dispose: Effect.void })),
      instructions: { entry: { put: entry => Effect.sync(() => void puts.push({ key: entry.key, value: entry.value })) } },
      compact: () => Effect.die("not called"),
    },
    tool: { transform: callback => Effect.sync(() => (callback(toolEditor(info => void tools.push(info))), { dispose: Effect.void })) },
  });

  return {
    transforms,
    load,
    registered: () => next(registrations),
    prompt: (sessionID: string) => Effect.runPromise(Effect.forEach(prompts, hook => hook({ prompt: promptEvent(sessionID) }), { discard: true })),
    puts,
    tools,
  };
}

test("skills in the ignored folders are removed after a load, even ones a later transform adds, using the bound settings and skill assets", async () => {
  const synced = join(dir, "synced");
  const plugin = await started({ ignore_claude_synced_skills: false, ignore_skill_folders: [synced] });

  expect(plugin.load().get("opencode-plugin")?.path).toContain(`.office/runtime/plugins/office/${"a".repeat(64)}/package/skills/`);

  // OpenCode reads the global skill folders in a transform registered after the plugin's.
  plugin.transforms.push(editor => {
    editor.add(skill("docx", join(synced, "bucket/docx/SKILL.md")));
    editor.add(skill("mine", join(dir, "mine/SKILL.md")));
  });

  const registered = plugin.registered();

  expect(plugin.load().has("docx")).toBe(true);
  await registered;
  expect([...plugin.load().keys()]).toContain("mine");
  expect(plugin.load().has("docx")).toBe(false);
});

test("a session gets the office's guidance once while it is unchanged and the compact_session tool", async () => {
  const plugin = await started({ ignore_claude_synced_skills: true, ignore_skill_folders: [] });

  await plugin.prompt("ses_one");
  await plugin.prompt("ses_one");

  expect(plugin.puts).toEqual([{ key: "office", value: await Effect.runPromise(officeInstructions(office)) }]);
  expect(plugin.tools.map(tool => [tool.name, tool.options])).toEqual([["compact_session", { codemode: false }]]);
});
