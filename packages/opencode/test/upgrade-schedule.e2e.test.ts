import { expect, test } from "bun:test";
import { standardProgram, typedProject } from "../../../test/support/typed-project.ts";

test("a rescheduled timer is a no-op without a server; a disabled timer refuses even if its unit still fires", async () => {
  using f = await typedProject();
  const id = "package.opencode.upgrade";
  const select = (override: { enabled: false } | { schedule: string }) => {
    f.write("office.ts", standardProgram("", "", JSON.stringify({ cron: { overrides: { [id]: override } } })));
    f.cli(0, "sync", "--packages");
  };
  select({ schedule: "15 9 * * *" });
  expect(f.cli(0, "cron", "list", "--json")).toContain("15 9 * * *");
  expect(f.cli(0, "applied", "cron", "run", id)).toContain("no OpenCode server; nothing to upgrade here. Run opencode upgrade by hand");
  select({ enabled: false });
  expect(f.cli(1, "applied", "cron", "run", id)).toContain(`cron ${id}: stale timer`);
}, 60_000);
