import { expect, test } from "bun:test";
import { hostEnvironment } from "../../../src/features/machine/host-env.ts";
import { run } from "../../support/effect.ts";
import { upgradeFixture } from "./opencode-upgrade.fixture.ts";

test("an applied upgrade screens the native upgrade, restarts only for changed OpenCode and verifies the new PID", async () => {
  await using f = await upgradeFixture();
  const { project, managed, result, calls, write } = f;
  const { office, jobs } = await managed();
  expect(jobs.find(job => job.id === "package.opencode.upgrade")?.calendar).toBe("*-*-* 07:30:00 UTC");
  project.write("office.ts", 'throw Error("must not evaluate desired settings")');
  const vars = Object.fromEntries((await run(hostEnvironment(office, []))).environment.variables);

  expect(vars).toMatchObject({ OPENCODE_DISABLE_AUTOUPDATE: "1", NPM_CONFIG_MIN_RELEASE_AGE: "3" });
  const unchanged = await result();

  expect(unchanged).toMatchObject({ code: 0, out: expect.stringContaining("already current at PID 2200") });
  expect(calls()).toEqual(["screened", "opencode upgrade"]);

  write("next", "2.3.2\n");
  const changed = await result();

  expect(changed).toMatchObject({ code: 0, out: expect.stringContaining("2.3.2 verified at systemd PID 3300") });
  expect(calls().filter((call) => call === "try-restart")).toHaveLength(1);
}, 60_000);
