import { expect, test } from "bun:test";
import { mkdirSync, renameSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { packageProject, read } from "../support/package-project.ts";
import { snapshotPath } from "./applied-settings.fixture.ts";

test("an office's runtime folder leading to another office's is refused by sync and by readers, and the other office's file is untouched", async () => {
  using a = await packageProject();
  a.sync();
  const runtime = a.path(".office/runtime");
  const other = join(a.root, "other/.office/runtime");
  const theirs = a.read(snapshotPath);
  mkdirSync(join(a.root, "other/.office"), { recursive: true });
  renameSync(runtime, other);
  symlinkSync(other, runtime);
  a.select([], { opencode: { ignore_claude_synced_skills: false } });
  expect(a.sync(1)).toContain(`${runtime}: expected a real folder`);
  expect(a.cli(1, "settings", "get", "opencode")).toContain("is a link or not a folder");
  expect(read(join(other, "settings.json"))).toBe(theirs);
}, 60_000);
