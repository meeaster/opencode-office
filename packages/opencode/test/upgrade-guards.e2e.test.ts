import { expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { unit } from "./server.fixture.ts";
import { upgradeFixture } from "./upgrade.fixture.ts";

test("failed updater, unavailable screening and a missing registration all refuse before restarting", async () => {
  using f = await upgradeFixture();
  const before = readFileSync(f.program);
  const pid = f.pid();
  f.set("fail");
  expect(await f.result()).toMatchObject({ code: 1, error: expect.stringContaining("upgrade exited 5") });
  appendFileSync(f.sfw, "\n# changed after sync\n");
  expect(await f.result()).toMatchObject({ code: 1, error: expect.stringContaining("does not match an applied Socket Firewall release") });
  rmSync(f.sfw);
  expect(await f.result()).toMatchObject({ code: 1, error: expect.stringContaining("refusing an unscreened upgrade") });
  rmSync(join(f.env.XDG_STATE_HOME, "opencode/service.json"));
  expect(await f.result()).toMatchObject({ code: 1, error: expect.stringContaining("cannot read OpenCode credentials") });
  expect(f.updates()).toEqual(["screened", "opencode upgrade"]);
  expect(readFileSync(f.program)).toEqual(before);
  expect(f.pid()).toBe(pid);
}, 60_000);

test("disabled screening leaves the binary alone; a stopped server stays stopped", async () => {
  using f = await upgradeFixture("restart", false);
  const before = readFileSync(f.program);
  expect(await f.result()).toMatchObject({ code: 1, error: expect.stringContaining("refusing an unscreened upgrade") });
  mkdirSync(join(f.home, "inactive"));
  writeFileSync(join(f.home, "inactive", unit), "");
  expect(existsSync(f.marker)).toBe(true);
  f.take();
  expect(await f.result()).toMatchObject({ code: 0, out: expect.stringContaining("is stopped") });
  expect(existsSync(f.marker)).toBe(true);
  expect(f.take().filter(line => /--user (?:start|restart|try-restart) /.test(line) && line.includes(unit))).toEqual([]);
  expect(f.updates()).toEqual([]);
  expect(readFileSync(f.program)).toEqual(before);
}, 60_000);
