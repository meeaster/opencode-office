import { expect, test } from "bun:test";
import { join } from "node:path";
import { Effect } from "effect";
import type { Skill } from "@opencode/plugin/effect";
import type { MCPEditor } from "@opencode/plugin/effect/mcp";
import type { SkillEditor } from "@opencode/plugin/effect/skill";

import { mcpEditor, skillEditor } from "../../../test/support/plugin-office.fixture.ts";
import { registerHex } from "../plugin/registration.ts";

const packageDir = join(import.meta.dir, "..");

/** The skills and MCP servers the plugin registers with `mcp` set as given. */
async function registered(mcp: boolean) {
  const skills: Array<(editor: SkillEditor) => void> = [];
  const servers: Array<(editor: MCPEditor) => void> = [];
  const registration = { dispose: Effect.void };

  await Effect.runPromise(Effect.scoped(registerHex({
    skill: { transform: callback => Effect.sync(() => (skills.push(callback), registration)) },
    mcp: { transform: callback => Effect.sync(() => (servers.push(callback), registration)) },
  }, packageDir, { mcp })));

  const added: Array<Skill.Info> = [];
  const set: Array<[string, unknown]> = [];

  for (const transform of skills) {
    transform(skillEditor(skill => { added.push(skill); }));
  }
  for (const transform of servers) {
    transform(mcpEditor((name, server) => { set.push([name, server]); }));
  }

  return { added, set };
}

test("the plugin registers the hex skill, and Hex's MCP server through the launcher only with mcp on", async () => {
  const on = await registered(true);

  expect(on.added.map(skill => [String(skill.id), String(skill.path)])).toEqual([["hex", join(packageDir, "skills/hex/SKILL.md")]]);
  expect(on.added[0]?.description).toStartWith("Use Hex");
  expect(on.added[0]?.content).not.toContain("description:");
  expect(on.set).toEqual([["hex", { type: "local", command: [join(packageDir, "bin/hex"), "mcp"] }]]);

  const off = await registered(false);

  expect(off.added.map(skill => String(skill.id))).toEqual(["hex"]);
  expect(off.set).toEqual([]);
});