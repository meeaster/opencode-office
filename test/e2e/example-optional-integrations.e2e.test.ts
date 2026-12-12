import { expect, test } from "bun:test";
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { toolPath } from "../../src/tool.ts";
import { typedProject } from "../support/typed-project.ts";
import { check, install } from "./author-example.fixture.ts";

test("optional integrations route Gmail and typecheck adapters against their providers and settings", async () => {
  using f = await typedProject({ withInstaller: true });
  install(f, "optional-integrations");
  f.cli(0, "sync", "--packages");
  expect(f.cli(0, "chatgpt-routing", "direct")).toBe('["calendar"]\n');
  expect(f.cli(0, "mock-executor", "apps")).toContain("gmail.search");
  expect(f.read(".agents/skills/review-checklist/SKILL.md")).toContain("name: review-checklist");

  cpSync(toolPath("test/support/invalid-adapter.fixture.txt"), join(f.dir, "invalid.ts"));
  expect(check(f, ["invalid.ts"])).toEqual({ status: 1, diagnostics: [
    "invalid.ts(10,106) TS2322",
    "invalid.ts(11,59) TS2551",
    "invalid.ts(12,30) TS2353",
    "invalid.ts(13,65) TS2353",
    "invalid.ts(20,22) TS2551",
  ] });
  rmSync(join(f.dir, "packages/local/mock-executor/public.ts"));
  expect(check(f, ["packages/local/chatgpt-routing"])).toEqual({ status: 1, diagnostics: [
    "packages/local/chatgpt-routing/executor.ts(2,30) TS2307",
  ] });
}, 60_000);
