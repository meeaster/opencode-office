import { expect, test } from "bun:test";
import { upgradeFixture } from "./upgrade.fixture.ts";

test("a screened updater that installs an older binary cannot downgrade the running server", async () => {
  using f = await upgradeFixture();
  const pid = f.pid();
  f.set("next", "2.2.0");
  expect(await f.result()).toMatchObject({ code: 1, error: expect.stringContaining("2.2.0 is older than the running 2.3.1; the older binary stays installed; reinstall the newer release before office up --upgrade") });
  expect(f.pid()).toBe(pid);
}, 60_000);
