import { expect, test } from "bun:test";
import { appendFileSync } from "node:fs";
import { appliedInUnit } from "../../../test/support/applied-in-unit.fixture.ts";
import { unit } from "./server.fixture.ts";
import { upgradeFixture } from "./upgrade.fixture.ts";

test("a screened upgrade from within the running server refuses to restart its caller", async () => {
  using f = await upgradeFixture();
  const before = f.pid();
  f.set("next", "2.3.2");
  const child = appliedInUnit(f, unit, "opencode", "upgrade");
  expect(child.exitCode, child.stderr.toString()).toBe(1);
  expect(child.stderr.toString()).toContain("refusing to restart the caller's unit; run from an outside terminal");
  expect(f.pid()).toBe(before);
  expect(f.updates()).toEqual([]);
  expect(f.cli(0, "check")).not.toContain("definition changed");

  // An unrelated change is known to the unit manager only when it applies the upgrade.
  appendFileSync(f.program, "\n");
  const result = await f.result("opencode", "upgrade");
  expect(result.code).toBe(1);
  expect(result.error).toContain("installed OpenCode 2.3.2");
  expect(result.error).toContain("Run office up --upgrade from an outside terminal");
  expect(result.error).not.toContain("applied command opencode upgrade exited");
  expect(f.updates()).toEqual(["screened", "opencode upgrade"]);
  expect(f.pid()).toBe(before);
}, 60_000);
