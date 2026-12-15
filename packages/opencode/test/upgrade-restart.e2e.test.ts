import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { upgradeFixture } from "./upgrade.fixture.ts";

test("a screened restart upgrade preserves the sibling and verifies the activated version", async () => {
  using f = await upgradeFixture("restart");
  expect(readFileSync(join(f.env.OFFICE_MACHINE_DIR, "env.sh"), "utf8")).toContain("export OPENCODE_DISABLE_AUTOUPDATE='1'");
  const sibling = join(f.home, "manager/office-studio-pkg-other.worker.service");
  const previous = readFileSync(sibling, "utf8");
  const pid = f.pid();
  const jobs: Array<{ id: string; calendar: string }> = JSON.parse(f.cli(0, "cron", "list", "--json"));
  expect(jobs.find(job => job.id === "package.opencode.upgrade")?.calendar).toBe("*-*-* 07:30:00 UTC");
  const desired = f.read("office.ts");
  f.write("office.ts", 'throw Error("must not evaluate desired settings")');
  expect(f.cli(0, "applied", "cron", "run", "package.opencode.upgrade")).toContain("already current at PID " + pid);
  expect(f.pid()).toBe(pid);
  f.set("next", "2.3.2");
  expect(f.cli(0, "applied", "command", "opencode", "upgrade")).toContain("2.3.2 verified at systemd PID");
  expect(f.updates()).toEqual(["screened", "opencode upgrade", "screened", "opencode upgrade"]);
  expect(f.pid()).not.toBe(pid);
  expect(readFileSync(sibling, "utf8")).toBe(previous);
  f.write("office.ts", desired);
  const checked = f.cli(0, "check");
  expect(checked).not.toContain("definition changed");
  expect(f.take().filter(line => line.includes("--user try-restart "))).toHaveLength(1);
  expect(checked).toContain("server runs 2.3.2");
  expect(checked).toMatch(/server.service.*active and ready as PID/);
}, 60_000);
