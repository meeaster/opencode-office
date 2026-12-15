import { expect, test } from "bun:test";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import type { AppliedSettings } from "../../sdk/applied-settings.ts";
import { git } from "../support/git.ts";
import { packageProject, read } from "../support/package-project.ts";
import { notes, snapshotPath } from "./applied-settings.fixture.ts";

test("sync publishes every selected package's settings, defaults included, before hooks, only when complete, and never into package sources", async () => {
  using o = await packageProject();
  const { dir, select } = o;
  o.declare("notes", notes);
  select([["notes", { count: 5 }]]);
  o.sync();
  const snapshot = join(dir, snapshotPath);
  const applied = () => {
    const snapshotFile: { packages: Record<string, AppliedSettings> } = JSON.parse(read(snapshot));

    return snapshotFile.packages;
  };

  // The template's rule takes precedence over the exclude block.
  expect(git(["check-ignore", "-v", snapshotPath], dir)).toStartWith(".gitignore:");
  expect(applied().opencode).toMatchObject({ ignore_claude_synced_skills: true, ignore_skill_folders: [] });
  expect(applied().seeds).toEqual({});
  expect(applied().notes).toEqual({ count: 5, label: "notes", fail: false });
  // The hook saw the settings it was applied with.
  expect(read(join(dir, "seen.json"))).toBe(read(snapshot));
  expect(existsSync(join(dir, "packages/local/notes/.settings.json"))).toBe(false);
  expect(git(["status", "--porcelain", "--untracked-files=all", "packages"], dir)).not.toContain(".settings.json");

  // An unchanged sync leaves the file alone: same bytes, same inode.
  const before = { text: read(snapshot), inode: statSync(snapshot).ino };
  expect(o.sync()).not.toContain(`wrote ${snapshotPath}`);
  expect({ text: read(snapshot), inode: statSync(snapshot).ino }).toEqual(before);

  // A rejected candidate leaves the previous values.
  select([["notes", { count: "many" }]]);
  expect(o.sync(1)).toContain("count");
  expect({ text: read(snapshot), inode: statSync(snapshot).ino }).toEqual(before);

  // A hook that throws after publication leaves the new values published.
  select([["notes", { count: 6, fail: true }]]);
  expect(o.sync(1)).toContain("late hook failure");
  expect(applied().notes).toEqual({ count: 6, label: "notes", fail: true });
  expect(read(join(dir, "seen.json"))).toBe(read(snapshot));
}, 60_000);
