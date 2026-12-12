import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "../../../test/support/git.ts";
import { commitProject as commit } from "../../../test/support/typed-project.ts";
import { promptEntries } from "../../../test/support/plugin.prompt.ts";
import { office, upstream, inventoryOf, state } from "./plugin.repos.fixture.ts";

setDefaultTimeout(60_000);

test("withdrawing an entry or the package keeps every checkout and stops managing it; references go on; the office's repository never takes checkouts or scratch work", async () => {
  using o = await office("withdrawal");
  const alpha = upstream(o.root, "withdrawn-alpha");

  o.select([{ name: "alpha", description: "The alpha project", url: alpha.url }, { name: "notes", description: "Local notes" }]);
  o.cli(0, "sync");
  git(["init", "-q", o.path("repos/notes")]);
  writeFileSync(o.path("repos/notes/today.md"), "notes\n");
  writeFileSync(o.path("repos/alpha/local.txt"), "mine\n");
  git(["add", "local.txt"], o.path("repos/alpha"));
  git(["-c", "user.name=Owner", "-c", "user.email=owner@example.com", "commit", "-qm", "local"], o.path("repos/alpha"));
  o.write("scratch/wip/draft.md", "draft\n");
  const kept = state(o.path("repos/alpha"));
  // The office's own repository: what `git add -A` would take.
  const added = () => git(["add", "--all", "--dry-run"], o.dir);

  expect(added()).not.toMatch(/repos\/|scratch\//);
  expect(await inventoryOf(o.dir)).toContain("- `repos/alpha/`: The alpha project");

  // Withdrawing the entry: the checkout stays, sync leaves it alone and sessions stop listing it.
  o.select([{ name: "notes", description: "Local notes" }]);
  o.calls();
  o.cli(0, "sync");
  expect(o.touching(o.calls(), o.path("repos"))).toEqual([]);
  expect(state(o.path("repos/alpha"))).toEqual(kept);
  expect(await inventoryOf(o.dir)).not.toContain("repos/alpha/");

  // Deselecting the package: the same, and no inventory at all.
  o.select(undefined);
  o.calls();
  o.cli(0, "sync");
  expect(o.touching(o.calls(), o.path("repos"))).toEqual([]);
  expect(state(o.path("repos/alpha"))).toEqual(kept);
  expect(readFileSync(o.path("repos/notes/today.md"), "utf8")).toBe("notes\n");
  expect(existsSync(o.path(".opencode/plugins/repos"))).toBe(false);
  expect(added()).not.toMatch(/repos\/|scratch\//);

  // A read-only reference is the references' own: it still updates to its ref.
  writeFileSync(join(o.manual.work, "README.md"), "moved\n");
  const moved = commit(o.manual.work);

  git(["push", "-q", "origin", "main"], o.manual.work);
  o.cli(0, "references", "update");
  expect(git(["rev-parse", "HEAD"], o.path("references/manual"))).toBe(moved);

  // Rules that no longer ignore repos/ fail check, which leaves the owner's .gitignore as it is.
  const ignore = readFileSync(o.path(".gitignore"), "utf8");

  expect(o.cli(1, "check")).not.toContain("is not ignored");
  writeFileSync(o.path(".gitignore"), ignore.replace("/repos/\n", ""));
  expect(o.cli(1, "check")).toContain("repos/ is not ignored by the office's Git rules, so its checkouts could be committed into the office; add /repos/ to .gitignore");
  expect(readFileSync(o.path(".gitignore"), "utf8")).toBe(ignore.replace("/repos/\n", ""));
});

test("every session gets the whole inventory, missing local checkouts included, wherever it starts; sync applies a changed description and a withdrawn entry", async () => {
  using o = await office("inventory");
  const alpha = upstream(o.root, "listed-alpha");
  const listed = (description: string) => [{ name: "alpha", description: "The alpha project", url: alpha.url }, { name: "life", description }];

  o.select(listed("Personal planning"));
  o.cli(0, "sync");
  o.write("repos/alpha/AGENTS.md", "# Alpha's own instructions\n");

  // The installed plugin attaches the same text at the root and inside a checkout, beside the office guidance.
  const atRoot = await promptEntries(o.bin, o.dir, o.dir, ["office", "repos"]);
  const inside = await promptEntries(o.bin, o.dir, o.path("repos/alpha"), ["office", "repos"]);

  expect(atRoot.repos).toContain("# Working repositories");
  expect(atRoot.repos).toContain("- `repos/alpha/`: The alpha project\n- `repos/life/`: Personal planning (local only, missing here)");
  expect(inside.repos).toBe(atRoot.repos);
  expect(inside.office).toBe(atRoot.office);
  expect(atRoot).not.toHaveProperty("packages");
  expect(atRoot.office).not.toMatch(/\bdesks?\b/i);

  o.select([{ name: "life", description: "Plans and journal" }]);
  o.cli(0, "sync");
  const changed = await inventoryOf(o.dir, o.path("repos/alpha"));

  expect(changed).toContain("- `repos/life/`: Plans and journal (local only, missing here)");
  expect(changed).not.toContain("repos/alpha/");
  expect(existsSync(o.path("repos/alpha/AGENTS.md"))).toBe(true);
});
