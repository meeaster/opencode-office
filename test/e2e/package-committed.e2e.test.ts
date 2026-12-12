// Folders under .office/ a package declares committed, in the compiled office: the exclude block
// leaves them out only from a package set applied whole, and is left as it is otherwise.
import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { git } from "../support/git.ts";
import { packageProject, read } from "../support/package-project.ts";

/** A package that declares `committed` and writes `.office/notes/x.md` in its sync. */
const keeper = (committed: Array<string>) => `{committed: ${JSON.stringify(committed)}, sync: ({office}) => Effect.sync(() => { mkdirSync(join(office.dir, ".office/notes"), {recursive: true}); writeFileSync(join(office.dir, ".office/notes/x.md"), "x\\n"); })}`;

/** Untracked entries of .office/ git status shows, but for the seeds package's store. */
const untracked = (dir: string) => git(["status", "--porcelain", "--untracked-files=all"], dir).split("\n").filter(line => line.includes(".office/") && !line.includes(".office/seeds/"));

test("a committed folder shows in git status, office's own folders and paths outside .office/ fail the load, and deselecting drops the exception", async () => {
  using o = await packageProject();
  const { dir, cli, select } = o;
  const exclude = join(dir, ".git/info/exclude");
  o.declare("keeper", keeper([".office/notes/"]));
  select(["keeper"]);
  cli(0, "sync");
  expect(read(exclude)).toContain("\n!/.office/notes/\n");
  expect(untracked(dir)).toEqual(["?? .office/notes/x.md"]);
  const block = read(exclude);

  for (const path of [".office/withdrawals/", ".office/runtime/", ".office/data/", "notes/"]) {
    o.declare("keeper", keeper([path]));
    const output = cli(1, "sync");

    expect(output).toContain("keeper/index.ts: committed[0]");
    expect(output).toContain(JSON.stringify(path));
    expect(read(exclude)).toBe(block);
  }

  o.declare("keeper", keeper([".office/notes/"]));
  cli(0, "sync");
  select([]);
  expect(o.read(".office/notes/x.md")).toBe("x\n");
  expect(cli(0, "sync")).toContain("excluded /.office/notes/ from commits (info/exclude)");
  expect(read(exclude)).not.toContain("/.office/notes/");
  expect(untracked(dir)).toEqual([]);
  expect(o.read(".office/notes/x.md")).toBe("x\n");
}, 60_000);

test("the exclude block's bytes stay through a sync with an unreadable package and one with a rejected candidate", async () => {
  using o = await packageProject();
  const { dir, cli, select } = o;
  const exclude = join(dir, ".git/info/exclude");
  o.declare("remote", "{}");
  o.declare("keeper", keeper([]));
  select(["remote", "keeper"]);
  cli(0, "sync");
  const block = read(exclude);

  // Each sync below would add the exception if it rewrote the block.
  o.declare("keeper", keeper([".office/notes/"]));
  rmSync(o.path("packages/local/remote/index.ts"));
  expect(cli(1, "sync")).toContain("remote");
  expect(read(exclude)).toBe(block);

  select(["keeper", "broken"]);
  o.declare("broken", '{setup: () => Effect.fail(new PackageError({message: "broken setup"}))}');
  expect(cli(1, "sync")).toContain("broken setup");
  expect(read(exclude)).toBe(block);
}, 60_000);
