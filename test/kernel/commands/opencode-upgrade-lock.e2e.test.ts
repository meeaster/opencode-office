import { expect, test } from "bun:test";
import { existsSync, rmSync, watch } from "node:fs";
import { join } from "node:path";
import { upgradeFixture } from "./opencode-upgrade.fixture.ts";

test("overlapping applied runs share one OS lock", async () => {
  await using f = await upgradeFixture();
  const { managed, result, calls, write, root } = f;
  await managed();
  write("hold-open", "");
  const entered = Promise.withResolvers<void>();
  const watcher = watch(root, () => {
    if (existsSync(join(root, "open-entered"))) {
      entered.resolve();
    }
  });
  const first = result();

  try {
    await Promise.race([entered.promise, first]);
    expect(existsSync(join(root, "open-entered"))).toBe(true);
    expect(await result()).toMatchObject({ code: 0, out: expect.stringContaining("already running") });
  } finally {
    watcher.close();
    rmSync(join(root, "hold-open"));
    await first;
  }

  expect((await first).code).toBe(0);
  expect(calls()).toEqual(["screened", "opencode upgrade"]);
}, 60_000);
