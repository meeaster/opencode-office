import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { git } from "../support/git.ts";
import { packageProject, write } from "../support/package-project.ts";
import { rules, snapshotPath, verifyGitUnavailable } from "./applied-settings.fixture.ts";

test("an enclosing repository needs Git on first and repeat sync", async () => {
  using o = await packageProject();
  git(["init", "-q", o.root]);
  write(join(o.root, ".gitignore"), rules);
  verifyGitUnavailable(o, o.root);
}, 60_000);

test("an office outside Git publishes without Git", async () => {
  using outside = await packageProject();
  rmSync(outside.path(".git"), { recursive: true });
  outside.shim("git", "exit 127");
  outside.sync();
  expect(JSON.parse(outside.read(snapshotPath)).packages.opencode).toMatchObject({ ignore_claude_synced_skills: true, ignore_skill_folders: [] });
}, 60_000);
