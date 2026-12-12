import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { git } from "../support/git.ts";
import { packageProject, read, write } from "../support/package-project.ts";
import { notes, snapshotPath } from "./applied-settings.fixture.ts";

test("a first sync in a Git office made by hand keeps the snapshot out of commits though a package's sync function throws, leaving the owner's files", async () => {
  using o = await packageProject();
  const { dir } = o;
  const exclude = join(dir, ".git/info/exclude");

  o.select([["notes", { fail: true }]]);
  o.declare("notes", notes);
  write(join(dir, ".gitignore"), "/owner-ignored\n");
  write(exclude, "# mine\n/owner-excluded\n");

  expect(o.sync(1)).toContain("late hook failure");
  expect(JSON.parse(read(join(dir, snapshotPath))).packages.notes.fail).toBe(true);
  expect(git(["check-ignore", "-v", snapshotPath], dir)).toStartWith(".git/info/exclude:");
  expect(git(["status", "--porcelain", "--untracked-files=all"], dir)).not.toContain(".office/runtime");
  expect(read(join(dir, ".gitignore"))).toBe("/owner-ignored\n");
  expect(read(exclude)).toStartWith("# mine\n/owner-excluded\n");
  expect(existsSync(join(dir, "packages/local/notes/.settings.json"))).toBe(false);

  // A block whose markers the owner broke is left as it is, and the sync says so and fails without
  // publishing the new settings: the earlier snapshot stays.
  const broken = `# mine\n${read(exclude).split("\n").find(line => line.startsWith("# office sync"))}\n`;
  const prior = read(join(dir, snapshotPath));

  write(exclude, broken);
  o.select([["notes", { fail: true, count: 9 }]]);
  expect(o.sync(1)).toContain("not one block");
  expect(read(exclude)).toBe(broken);
  expect(read(join(dir, snapshotPath))).toBe(prior);
}, 60_000);

test("a first sync in a Git office whose exclude block is broken publishes no snapshot for Git to see", async () => {
  using o = await packageProject();
  const { dir } = o;
  const exclude = join(dir, ".git/info/exclude");
  const broken = "# mine\n# office sync: its plumbing, rewritten on each sync. Add your own lines outside this block.\n/owner-excluded\n";

  o.write(".gitignore", "node_modules/\n");
  write(exclude, broken);

  const output = o.sync(1);

  expect(output).toContain("not one block");
  expect(o.has(".office/packages")).toBe(false);
  expect(existsSync(join(dir, snapshotPath))).toBe(false);
  expect(git(["status", "--porcelain", "--untracked-files=all"], dir)).not.toContain(".office/runtime");
  expect(read(exclude)).toBe(broken);
}, 60_000);
