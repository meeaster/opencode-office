// The fanout package: what sync delivers for an office that selects it.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { sync } from "../../../src/commands/sync.ts";
import { run } from "../../../test/support/effect.ts";
import { readOffice } from "../../../test/support/office.ts";
import { recordSharedTools } from "../../../test/support/sync.fixture.ts";

const scratch: Array<string> = [];

afterEach(() => {
  for (const dir of scratch.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sync delivers the plugin and the skill, and turns on codemode_agents for the managed server", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "fanout-package-")));

  scratch.push(dir);
  writeFileSync(join(dir, "office.yaml"), "name: test\nstate: runtime\nopencode: { mode: host, managed: true, url: http://127.0.0.1:49374 }\npackages:\n  - name: fanout\n");
  recordSharedTools(dir);
  const office = await readOffice(dir);

  await run(sync(office));
  expect(readFileSync(join(dir, ".opencode/plugins/fanout/index.js"), "utf8")).toContain("skills/fanout/SKILL.md");
  expect(existsSync(join(dir, ".office/packages/fanout/skills/fanout/SKILL.md"))).toBe(true);
  expect(JSON.parse(readFileSync(join(office.state, "data/opencode/config.json"), "utf8"))).toEqual({ experimental: { codemode_agents: true } });
});