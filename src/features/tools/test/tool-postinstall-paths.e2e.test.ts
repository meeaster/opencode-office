import { expect, test } from "bun:test";
import { mkdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lifecycleProject } from "../../../../test/e2e/lifecycle-project.fixture.ts";
import { example } from "./tool-postinstall.fixture.ts";

test("copied folder offers refuse symlinks, and package data must be a real folder in the office", async () => {
  using f = await lifecycleProject();
  const { folder } = await example(f);
  f.sync();
  const source = join(folder, "spec-review");
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, "SKILL.md"), "# Review\n");
  symlinkSync("SKILL.md", join(source, "alias.md"));
  expect(f.cli(1, "sync", "--packages")).toContain("alias.md: symbolic link");
  unlinkSync(join(source, "alias.md"));
  const packageData = join(f.dir, ".office/data/spec-kit");
  const redirected = join(f.home, "redirected");
  renameSync(packageData, redirected);
  symlinkSync(redirected, packageData);
  expect(f.cli(1, "sync", "--packages")).toContain("must be a real folder inside the office, without symlinks");
}, 30_000);
