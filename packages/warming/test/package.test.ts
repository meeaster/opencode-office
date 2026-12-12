import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import type { Schema } from "effect";
import { expectOfficeError, failureOf } from "../../../test/support/effect.ts";
import { sharedToolsLock } from "../../../test/support/test-package.ts";
import { syncUnit, unitMise, unitProject, writeUnit } from "../../../test/support/typed-unit.ts";

const scratch: Array<string> = [];

afterEach(() => {
  for (const dir of scratch.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function office(settings: Partial<Record<string, Schema.Json>>) {
  const root = mkdtempSync(join(tmpdir(), "warming-package-"));
  scratch.push(root);
  const dir = join(root, "office");
  writeUnit(dir, {
    imports: 'import { Warming } from "@office/core/warming";',
    program: `yield* Warming(${JSON.stringify(settings)});`,
  });
  writeFileSync(join(dir, "office.lock"), sharedToolsLock("  core:bun: { version: 1.4.4 }"));
  return dir;
}

test("sync delivers the bundled plugin and the panel's built bundle without its sources, and applies the settings with their defaults", async () => {
  const dir = office({ models: { "claude-agent/opus": {}, "amazon-bedrock/claude-sonnet": { window: "1h" } } });
  await syncUnit(dir);
  expect(existsSync(join(dir, ".opencode/plugins/warming/index.js"))).toBe(true);
  expect(readdirSync(join(dir, ".office/packages/warming/gui"), { recursive: true })).toEqual(["dist", join("dist", "gui-experimental.cjs")]);
  expect(JSON.parse(readFileSync(join(dir, ".office/runtime/settings.json"), "utf8")).packages.warming).toEqual({
    cacheTTL: "5m",
    window: "30m",
    models: { "claude-agent/opus": {}, "amazon-bedrock/claude-sonnet": { window: "1h" } },
  });
});

test.each([
  { field: "window", settings: { window: "5 minutes" }, reason: "a positive duration" },
  { field: "cacheTTL", settings: { models: { "claude-agent/opus": { cacheTTL: "30s" } } }, reason: "a duration longer than 30s" },
  { field: "interval", settings: { interval: "4m30s" }, reason: "Expected no excess property" },
])("warming rejects invalid $field settings during selection", async ({ field, settings, reason }) => {
  const dir = office(settings);
  const error = await failureOf(unitProject(dir).pipe(Effect.provide(unitMise(dir))));
  expectOfficeError(error, reason);
  expect(error.message).toContain("warming at");
  expect(error.message).toContain(`["${field}"]`);
});
