import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Location } from "@opencode/plugin/effect";
import type { Skill, Tool } from "@opencode/plugin/effect";
import type { SessionHooks } from "@opencode/plugin/effect/session";
import type { ToolEditor } from "@opencode/plugin/effect/tool";
import { Effect, Schema } from "effect";

import { hookHandler, officePlugin, promptEvent, skillEditor, startPlugin } from "../../../test/support/plugin-office.fixture.ts";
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

const toolEditor = (add: (info: Tool.Info) => void): ToolEditor => ({ add, list: () => [], get: () => undefined, namespace: () => {}, update: () => {}, remove: () => {} });

test("a session gets the office's guidance once while it is unchanged, the office skill and the compact_session tool", async () => {
  const plugin = await officePlugin<Host>("office", office, { office: {} }, "a".repeat(64));
  const skills: Array<Skill.Info> = [];
  const prompts: Array<(events: Partial<SessionHooks>) => Effect.Effect<void>> = [];
  const puts: Array<{ key: string; value: unknown }> = [];
  const tools: Array<Tool.Info> = [];
  const location = Schema.decodeUnknownSync(Location.PublicRef)({ directory: office });

  close = await startPlugin(plugin, {
    location,
    skill: { transform: callback => Effect.sync(() => (callback(skillEditor(info => skills.push(info))), { dispose: Effect.void })) },
    session: {
      hook: (name, handler) => Effect.sync(() => (prompts.push(hookHandler(name, handler)), { dispose: Effect.void })),
      instructions: { entry: { put: entry => Effect.sync(() => void puts.push({ key: entry.key, value: entry.value })) } },
      compact: () => Effect.die("not called"),
    },
    tool: { transform: callback => Effect.sync(() => (callback(toolEditor(info => void tools.push(info))), { dispose: Effect.void })) },
  });

  expect(skills.find(skill => skill.id === "office")?.path).toContain(`.office/runtime/plugins/office/${"a".repeat(64)}/package/skills/`);
  for (let i = 0; i < 2; i++) {
    await Effect.runPromise(Effect.forEach(prompts, hook => hook({ prompt: promptEvent("ses_one") }), { discard: true }));
  }

  expect(puts).toEqual([{ key: "office", value: await Effect.runPromise(officeInstructions(office)) }]);
  expect(tools.map(tool => [tool.name, tool.options])).toEqual([["compact_session", { codemode: false }]]);
});
