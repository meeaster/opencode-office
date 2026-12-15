import { expect, test } from "bun:test";
import { existsSync, rmSync, watch } from "node:fs";
import { join } from "node:path";
import { upgradeFixture } from "./upgrade.fixture.ts";

test("overlapping applied runs share one OS lock", async () => {
  using f = await upgradeFixture();
  f.set("hold");
  const entered = Promise.withResolvers<void>();
  const watcher = watch(f.home, () => {
    if (existsSync(join(f.home, "entered"))) {
      entered.resolve();
    }
  });
  const first = f.result();

  try {
    await Promise.race([entered.promise, first]);
    expect(existsSync(join(f.home, "entered"))).toBe(true);
    expect(await f.result()).toMatchObject({ code: 0, out: expect.stringContaining("already running") });
  } finally {
    watcher.close();
    rmSync(join(f.home, "hold"));
    await first;
  }

  expect((await first).code).toBe(0);
  expect(f.updates()).toEqual(["screened", "opencode upgrade"]);
}, 60_000);
