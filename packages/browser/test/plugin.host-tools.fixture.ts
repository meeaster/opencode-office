import assert from "node:assert/strict";
import { symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { importPlugin } from "../../../test/support/plugin-office.fixture.ts";
import type { Host } from "../plugin/index.ts";
import { startBrowser } from "./plugin.session.fixture.ts";

const office = process.argv[2];
const plugin = await importPlugin<Host>(join(office, ".opencode/plugins/browser/index.js"));
const tools = join(office, "tools");
const generation = join(tools, "generations/approved");
const path = join(generation, "agent-browser");
const session = await startBrowser(plugin);

const registeredCommand = () => {
  const server = session.servers().get("agent-browser");

  return server?.type === "local" ? [...server.command] : undefined;
};

try {
  assert.equal(registeredCommand(), undefined);
  assert.match(session.skill(), /agent-browser`: no applied executable/);
  symlinkSync(generation, join(tools, "current"));
  const reloads = [await session.reloaded(), await session.reloaded()];

  assert.deepEqual(reloads.map(reload => reload.domain).sort(), ["mcp", "skill"], "activation must reload MCP and skills");
  assert.deepEqual(registeredCommand(), [path, "mcp", "--tools", "core"]);

  writeFileSync(path, "changed executable");
  assert.equal(registeredCommand(), undefined);
  assert.match(session.skill(), /office neither runs a changed tool nor substitutes another copy/);
} finally {
  await session.close();
}
