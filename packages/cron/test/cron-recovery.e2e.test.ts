import { expect, test } from "bun:test";
import { readlinkSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { lifecycleProject } from "../../../test/e2e/lifecycle-project.fixture.ts";

test("down names a changed report without a temp folder and still removes the timers; missing core stops Compose only, naming the way back", async () => {
  using o = await lifecycleProject();
  o.write("compose.yaml", "services: {cache: {image: redis}}\n");
  o.pkg("report", "{}");
  o.select(["report"], { options: { cron: {} } });
  o.sync();
  o.cli(0, "up");
  expect(o.files()).toContain("office-studio-cron-package.references.update.timer");
  const module = "packages/local/report/index.ts";
  const original = o.read(module);
  o.write(module, 'throw Error("broken report")');
  const tmp = o.env.TMPDIR;
  o.env.TMPDIR = join(o.home, "missing");
  expect(o.cli(1, "down")).toContain("package report: left out of shutdown");
  o.env.TMPDIR = tmp;
  expect(o.files()).toEqual([]);
  expect(o.take().join("\n")).toMatch(/docker compose -p office-studio .* down/);
  o.write(module, original);
  o.cli(0, "up");
  expect(o.files()).toContain("office-studio-cron-package.references.update.timer");
  const core = join(o.dir, "node_modules/@office/core");
  const target = readlinkSync(core);
  rmSync(core);
  expect(o.cli(1, "down")).toContain("restore the installation with office install and run office down again");
  expect(o.files()).toContain("office-studio-cron-package.references.update.timer");
  expect(o.take().join("\n")).toMatch(/docker compose -p office-studio .* down/);
  // What office install restores; the fixture has no Socket Firewall for install to run with.
  symlinkSync(target, core);
  o.cli(0, "down");
  expect(o.files()).toEqual([]);
}, 30_000);
