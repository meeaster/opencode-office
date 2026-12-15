import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { upgradeFixture } from "./upgrade.fixture.ts";

test("a screened hold upgrade preserves the sibling and verifies the activated version", async () => {
  using f = await upgradeFixture("hold");
  const sibling = join(f.home, "manager/office-studio-pkg-other.worker.service");
  const previous = readFileSync(sibling, "utf8");
  const pid = f.pid();
  expect(f.cli(0, "check")).not.toMatch(/WARN|FAIL/);
  f.set("next", "2.3.2");
  expect(f.cli(0, "opencode", "upgrade")).toContain("holding 2.3.1");
  expect(f.updates()).toEqual(["screened", "opencode upgrade"]);
  expect(f.pid()).toBe(pid);
  expect(f.cli(0, "check")).toMatch(/server.service.*definition changed.*office up --upgrade/);
  expect(f.cli(0, "up", "--upgrade")).toContain("ready as PID " + f.pid());
  expect(f.pid()).not.toBe(pid);
  const checked = f.cli(0, "check");
  expect(checked).toContain("server runs 2.3.2");
  expect(checked).not.toMatch(/WARN|FAIL/);
  expect(readFileSync(sibling, "utf8")).toBe(previous);
  f.cli(0, "down");
  expect(f.files()).toEqual([]);
}, 60_000);
