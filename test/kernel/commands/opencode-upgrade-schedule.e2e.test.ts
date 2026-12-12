import { expect, test } from "bun:test";
import { hostEnvironment } from "../../../src/features/machine/host-env.ts";
import { run } from "../../support/effect.ts";
import { upgradeFixture } from "./opencode-upgrade.fixture.ts";

test("the package schedule can change; its job remains without a server, but the environment policy stays server-only", async () => {
  await using f = await upgradeFixture();
  const { publish, result, calls } = f;
  const { office, jobs } = await publish({ schedule: "15 9 * * *" }, false);
  expect(jobs.find(job => job.id === "package.opencode.upgrade")?.calendar).toBe("*-*-* 09:15:00 UTC");
  expect(Object.fromEntries((await run(hostEnvironment(office, []))).environment.variables)).not.toHaveProperty("OPENCODE_DISABLE_AUTOUPDATE");
  expect(await result()).toMatchObject({ code: 0, out: expect.stringContaining("this office has no OpenCode server; nothing to upgrade") });
  expect(calls()).toEqual([]);
}, 60_000);

test("a stale timer cannot upgrade after its job is disabled", async () => {
  await using f = await upgradeFixture();
  const { publish, result, calls } = f;
  await publish({ enabled: false });
  expect(await result()).toMatchObject({ code: 1, error: expect.stringContaining("cron package.opencode.upgrade: stale timer") });
  expect(calls()).toEqual([]);
}, 60_000);
