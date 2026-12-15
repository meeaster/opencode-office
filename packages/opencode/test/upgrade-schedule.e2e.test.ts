import { expect, test } from "bun:test";
import { standardProgram, typedProject } from "../../../test/support/typed-project.ts";

test("removing the server withdraws its rescheduled upgrade job even if the stale timer still fires", async () => {
  using f = await typedProject();
  const id = "package.opencode.upgrade";
  f.write("office.ts", standardProgram("", "", JSON.stringify({
    opencode: { server: { url: "http://127.0.0.1:49374" } },
    cron: { overrides: { [id]: { schedule: "15 9 * * *" } } },
  })));
  f.cli(0, "sync", "--packages");
  expect(f.cli(0, "cron", "list", "--json")).toContain("15 9 * * *");
  f.write("office.ts", standardProgram("", ""));
  f.cli(0, "sync", "--packages");
  expect(f.cli(0, "cron", "list")).not.toContain(id);
  expect(f.cli(1, "applied", "cron", "run", id)).toContain(`cron ${id}: stale timer`);
}, 60_000);
