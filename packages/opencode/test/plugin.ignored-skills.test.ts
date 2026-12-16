import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Location, Skill } from "@opencode/plugin/effect";
import type { SessionHooks } from "@opencode/plugin/effect/session";
import type { SkillEditor } from "@opencode/plugin/effect/skill";
import { Effect, Schema } from "effect";

import { hookHandler, officePlugin, promptEvent, startPlugin } from "../../../test/support/plugin-office.fixture.ts";
import type { Host } from "../plugin/index.ts";

let dir: string;
let office: string;
let close: (() => Promise<void>) | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "opencode-plugin-"));
  office = join(dir, "office");
  mkdirSync(office);
});

afterEach(async () => {
  await close?.();
  close = undefined;
  rmSync(dir, { recursive: true, force: true });
});

const skill = (id: string, path: string) => Schema.decodeUnknownSync(Skill.Info)({ id, name: id, description: id, path, content: "" });

const next = (waiting: Array<() => void>) => new Promise<void>(resolve => {
  waiting.push(resolve);
});

/** The OpenCode plugin started with fake domains that apply skill transforms in registration order, as OpenCode does. */
async function started(settings: { ignore_claude_synced_skills: boolean; ignore_skill_folders: Array<string> }, directory = office) {
  const digest = "a".repeat(64);
  const plugin = await officePlugin<Host>("opencode", office, { opencode: settings }, digest);
  const transforms: Array<(editor: SkillEditor) => void> = [];
  const registrations: Array<() => void> = [];
  const prompts: Array<(events: Partial<SessionHooks>) => Effect.Effect<void>> = [];
  const location = Schema.decodeUnknownSync(Location.PublicRef)({ directory });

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
    agent: { transform: () => Effect.succeed({ dispose: Effect.void }), reload: () => Effect.void },
    mcp: { list: () => Effect.succeed({ data: [], location }) },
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
    },
  });

  return {
    transforms,
    load,
    registered: () => next(registrations),
    prompt: (sessionID: string) => Effect.runPromise(Effect.forEach(prompts, hook => hook({ prompt: promptEvent(sessionID) }), { discard: true })),
  };
}

test("skills in the ignored folders are removed after a load, even ones a later transform adds, using the bound settings", async () => {
  const synced = join(dir, "synced");
  const plugin = await started({ ignore_claude_synced_skills: false, ignore_skill_folders: [synced] });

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

  plugin.transforms.push(editor => editor.add(skill("later", join(synced, "later/SKILL.md"))));
  await plugin.prompt("ses_one");
  expect(plugin.load().has("later")).toBe(false);
  expect(plugin.load().has("docx")).toBe(false);
});

test("the filter is inactive outside the office", async () => {
  const plugin = await started({ ignore_claude_synced_skills: false, ignore_skill_folders: [dir] }, dir);

  plugin.transforms.push(editor => editor.add(skill("mine", join(dir, "mine/SKILL.md"))));
  await plugin.prompt("ses_one");
  expect(plugin.load().has("mine")).toBe(true);
});
