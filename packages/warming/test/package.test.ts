import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { sync } from "../../../src/commands/sync.ts";
import { run } from "../../../test/support/effect.ts";
import { readOffice } from "../../../test/support/office.ts";
import { recordSharedTools } from "../../../test/support/sync.fixture.ts";

const scratch: string[] = [];

afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function office(settings: string) {
  const dir = mkdtempSync(join(tmpdir(), "warming-package-"));

  scratch.push(dir);
  writeFileSync(join(dir, "office.yaml"), `name: test\nopencode: { mode: host, url: http://127.0.0.1:49374 }\npackages:\n  - name: warming\n    settings:\n${settings}`);
  recordSharedTools(dir);

  return dir;
}

test("sync delivers the bundled plugin and the panel's built bundle without its sources, and applies the settings with their defaults; a duration that doesn't read, a cacheTTL within the 30s margin or the removed interval fails the package", async () => {
  const dir = office("      models:\n        claude-agent/opus: {}\n        amazon-bedrock/claude-sonnet: { window: 1h }\n");

  await run(sync(await readOffice(dir)));
  expect(existsSync(join(dir, ".opencode/plugins/warming/index.js"))).toBe(true);
  expect(readdirSync(join(dir, ".office/packages/warming/gui"), { recursive: true })).toEqual(["dist", join("dist", "gui-experimental.cjs")]);
  expect(JSON.parse(readFileSync(join(dir, ".office/runtime/settings.json"), "utf8")).packages.warming).toEqual({
    cacheTTL: "5m",
    window: "30m",
    models: { "claude-agent/opus": {}, "amazon-bedrock/claude-sonnet": { window: "1h" } },
  });

  const wrong = office("      window: 5 minutes\n");
  const failure: unknown = await run(sync(await readOffice(wrong))).catch((error: unknown) => error);

  expect(JSON.stringify(failure)).toContain("FAILED package warming: packages.warming.settings.window: a positive duration such as 4m30s, 30m or 1h");

  for (const [settings, message] of [
    ["      models:\n        claude-agent/opus: { cacheTTL: 30s }\n", "packages.warming.settings.models.claude-agent/opus.cacheTTL: a duration longer than 30s, such as 5m or 1h"],
    ["      interval: 4m30s\n", "packages.warming.settings.interval: the package declares no such setting"],
  ] as const) {
    const refused: unknown = await run(sync(await readOffice(office(settings)))).catch((error: unknown) => error);

    expect(JSON.stringify(refused)).toContain(message);
  }
});
