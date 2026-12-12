import { expect, test } from "bun:test";
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lifecycleProject } from "./lifecycle-project.fixture.ts";

test("sync refuses an edited core delivery and restores a missing one from the installed project", async () => {
  using f = await lifecycleProject();
  f.sync();
  const delivered = ".office/packages/office";
  const file = `${delivered}/office.ts`;
  const original = f.read(file);
  const edited = original + "\n// local edit\n";
  const lock = f.read("pnpm-lock.yaml");
  writeFileSync(join(f.dir, file), edited);
  expect(f.cli(1, "sync", "--packages")).toContain("unowned or changed since sync");
  expect(f.read(file)).toBe(edited);
  renameSync(join(f.dir, delivered), join(f.root, "saved"));
  f.sync();
  expect(f.read(file)).toBe(original);
  expect(f.read("pnpm-lock.yaml")).toBe(lock);
}, 30_000);
