import { expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { git } from "../support/git.ts";
import { packageProject, read, write } from "../support/package-project.ts";
import { snapshotPath } from "./applied-settings.fixture.ts";

test("an office inside another repository's worktree publishes only when that repository ignores the snapshot, and its exclude file is left alone", async () => {
  using o = await packageProject();
  const { root: enclosing, dir, sync } = o;
  const exclude = join(enclosing, ".git/info/exclude");
  rmSync(o.path(".git"), { recursive: true });
  git(["init", "-q", enclosing]);
  o.write(".gitignore", "node_modules/\n");
  const excluded = read(exclude);

  expect(sync(1)).toContain(`Git doesn't ignore ${snapshotPath}, so it would be committed`);
  expect(existsSync(join(dir, snapshotPath))).toBe(false);
  expect(read(exclude)).toBe(excluded);

  write(join(enclosing, ".gitignore"), "/studio/.office/\n");
  expect(sync(1)).toContain("Git doesn't ignore .opencode/plugins/opencode/");
  expect(existsSync(join(dir, ".opencode/plugins/opencode"))).toBe(false);
  expect(read(exclude)).toBe(excluded);
  write(join(enclosing, ".gitignore"), "/studio/.office/\n/studio/.opencode/plugins/office/\n/studio/.opencode/plugins/opencode/\n/studio/.opencode/plugins/references/\n");
  sync(0);
  expect(existsSync(join(dir, snapshotPath))).toBe(true);
  expect(read(exclude)).toBe(excluded);
}, 60_000);
