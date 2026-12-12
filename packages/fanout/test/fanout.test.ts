// The fanout package: what sync delivers for an office that selects it.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { sharedToolsLock } from "../../../test/support/test-package.ts";
import { syncUnit, writeUnit } from "../../../test/support/typed-unit.ts";

const scratch: Array<string> = [];

afterEach(() => {
  for (const dir of scratch.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sync delivers the plugin and the skill, and turns on codemode_agents for the managed server", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fanout-package-")));
  scratch.push(root);
  const dir = join(root, "office");
  writeUnit(dir, {
    standard: { opencode: { server: { url: "http://127.0.0.1:49374" } } },
    imports: 'import { Fanout } from "@office/core/fanout";',
    program: "yield* Fanout();",
  });
  writeFileSync(join(dir, "office.lock"), sharedToolsLock("  core:bun: { version: 1.4.4 }"));
  await syncUnit(dir);
  expect(readFileSync(join(dir, ".opencode/plugins/fanout/index.js"), "utf8")).toContain("skills/fanout/SKILL.md");
  expect(existsSync(join(dir, ".office/packages/fanout/skills/fanout/SKILL.md"))).toBe(true);
  expect(JSON.parse(readFileSync(join(root, "state/data/opencode/config.json"), "utf8"))).toEqual({ experimental: { codemode_agents: true } });
});
