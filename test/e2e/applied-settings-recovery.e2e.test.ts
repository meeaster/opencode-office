import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { git } from "../support/git.ts";
import { packageProject } from "../support/package-project.ts";
import { notes, snapshotPath } from "./applied-settings.fixture.ts";

test("an unreadable selection keeps the last delivery and settings until repaired, when a package is deselected", async () => {
  using o = await packageProject();
  o.declare("notes", notes);
  o.declare("shared", "{}");
  o.declare("retired", "{}");
  o.select(["shared", "retired", ["notes", { count: 4 }]]);
  o.sync();
  const published = o.read(snapshotPath);
  expect(JSON.parse(published).packages.retired).toEqual({});
  const delivery = o.read(".office/packages/shared/index.ts");
  rmSync(o.path("packages/local/shared/index.ts"));
  o.select(["shared", ["notes", { count: 9 }]]);
  expect(o.sync(1)).toContain("shared");
  expect(o.read(snapshotPath)).toBe(published);
  expect(o.read(".office/packages/shared/index.ts")).toBe(delivery);

  o.declare("shared", "{}");
  o.write(".gitignore", o.read(".gitignore").replace("/.office/runtime/\n", ""));
  o.sync();
  const { packages } = JSON.parse(o.read(snapshotPath));
  expect(packages.notes.count).toBe(9);
  expect(packages.retired).toBeUndefined();
  expect(git(["check-ignore", "-v", snapshotPath], o.dir)).toContain("info/exclude:");
}, 60_000);
