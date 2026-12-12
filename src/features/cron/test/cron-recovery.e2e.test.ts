import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { lifecycleProject } from "../../../../test/e2e/lifecycle-project.fixture.ts";

test("down names a changed report without a temp folder; missing core still permits native timer and Compose cleanup", async () => {
  using o = await lifecycleProject();
  o.pkg("report", "{}");
  o.select(["report"], { options: { cron: {} } });
  o.sync();
  o.cli(0, "up");
  expect(o.files()).toHaveLength(6);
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
  expect(o.files()).toHaveLength(6);
  rmSync(join(o.dir, "node_modules/@office/core"));
  expect(o.cli(1, "down")).toContain("package down hooks failed");
  expect(o.files()).toEqual([]);
  expect(o.take().join("\n")).toMatch(/docker compose -p office-studio .* down/);
}, 30_000);
