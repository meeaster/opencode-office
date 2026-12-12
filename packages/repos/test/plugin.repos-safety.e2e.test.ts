import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "../../../test/support/git.ts";
import { commitProject as commit } from "../../../test/support/typed-project.ts";
import { office, upstream, inventoryOf } from "./plugin.repos.fixture.ts";

setDefaultTimeout(60_000);

test("sync fetches only a checkout of the office's own, only from where its declared URL leads, only into remote-tracking branches; check names what is wrong with each folder, and sessions say which are no checkout", async () => {
  using o = await office("effective");
  const beta = upstream(o.root, "effective-beta");
  const other = upstream(o.root, "effective-other");
  const credentialed = "https://user:s3cret@example.invalid/cred.git";
  const outside = join(o.root, "effective-outside");

  // Where git fetches from is the first origin URL, not the last one `git config --get` reads.
  git(["clone", "-q", other.url, o.path("repos/dual")]);
  git(["config", "--add", "remote.origin.url", beta.url], o.path("repos/dual"));
  // The checkout's own rule sends its origin elsewhere.
  git(["clone", "-q", beta.url, o.path("repos/bent")]);
  git(["config", `url.${other.url}.insteadOf`, beta.url], o.path("repos/bent"));
  // An origin with credentials in it, never shown.
  git(["init", "-q", o.path("repos/cred")]);
  git(["remote", "add", "origin", credentialed], o.path("repos/cred"));
  // A link to a checkout elsewhere, and a linked worktree whose metadata is elsewhere.
  git(["clone", "-q", beta.url, outside]);
  symlinkSync(outside, o.path("repos/linked"));
  git(["worktree", "add", "-q", "-b", "away", o.path("repos/away")], outside);
  // A file, and an owner's plain folder, where checkouts are declared.
  o.write("repos/file", "a file\n");
  o.write("repos/plain/notes.md", "notes\n");
  const entries = [
    { name: "beta", description: "Beta", url: beta.url },
    { name: "relative", description: "Relative to the office", url: "../effective-other.git" },
    { name: "dual", description: "Two origins", url: beta.url },
    { name: "bent", description: "Rewritten", url: beta.url },
    { name: "cred", description: "Credentials", url: "https://example.invalid/cred.git" },
    { name: "linked", description: "A link", url: beta.url },
    { name: "away", description: "Elsewhere", url: beta.url },
    { name: "file", description: "A file", url: beta.url },
    { name: "plain", description: "A plain folder" },
  ];
  o.select(entries);
  o.cli(1, "sync");
  // A worktree of a checkout under repos/ shares its metadata there, so it is fetched like it.
  git(["worktree", "add", "-q", "-b", "side", o.path("repos/beta-side")], o.path("repos/beta"));
  o.select([...entries, { name: "beta-side", description: "A worktree", url: beta.url }]);

  // The owner's own fetch mapping into local branches, pruning and tags: none applies.
  const mapped = o.path("repos/beta");

  git(["config", "remote.origin.fetch", "+refs/heads/*:refs/heads/*"], mapped);
  git(["config", "fetch.prune", "true"], mapped);
  git(["checkout", "-q", "-b", "work"], mapped);
  git(["branch", "-q", "keep", "origin/main"], mapped);
  const kept = git(["rev-parse", "refs/heads/keep"], mapped);

  git(["push", "-q", "origin", "main:old"], beta.work);
  o.cli(1, "sync");
  git(["push", "-q", "origin", ":old"], beta.work);
  writeFileSync(join(beta.work, "README.md"), "moved\n");
  const moved = commit(beta.work);

  git(["tag", "v1"], beta.work);
  git(["push", "-q", "origin", "main", "v1"], beta.work);
  o.calls();
  const synced = o.cli(1, "sync");
  const calls = o.calls();
  const fetched = (name: string) => o.touching(calls, o.path(`repos/${name}`)).some(line => / fetch\b/.test(line));

  expect(synced).toMatch(/repos: repos\/beta\/: fetched/);
  expect(synced).toMatch(/repos: repos\/beta-side\/: fetched/);
  expect(synced).toMatch(/repos: repos\/relative\/: fetched/);
  expect(synced).toContain(`repos/dual/ has origin ${other.url}, not the declared ${beta.url}; not fetched`);
  expect(synced).toContain(`repos/bent/ fetches origin from ${other.url}, not from ${beta.url}`);
  expect(synced).toContain("repos/cred/ has origin https://***@example.invalid/cred.git, not the declared https://example.invalid/cred.git");
  expect(synced).not.toContain("s3cret");
  expect(synced).toContain("repos/linked/ is a link; sync writes only to folders of the office's own; not fetched");
  expect(synced).toContain("repos/away/ keeps its Git metadata outside repos/; sync writes only to folders of the office's own; not fetched");
  expect(synced).toContain("repos/file/ is not a folder; not fetched");

  for (const name of ["dual", "bent", "cred", "linked", "away", "file"]) {
    expect(fetched(name), name).toBe(false);
  }
  // Only remote-tracking branches moved: the owner's branches, a pruned branch's tracking ref and tags are as they were.
  expect(git(["rev-parse", "refs/remotes/origin/main"], mapped)).toBe(moved);
  expect(git(["rev-parse", "refs/heads/keep"], mapped)).toBe(kept);
  expect(git(["rev-parse", "refs/heads/main"], mapped)).toBe(kept);
  expect(git(["for-each-ref", "--format=%(refname)", "refs/remotes/origin/old", "refs/tags"], mapped)).toBe("refs/remotes/origin/old");
  expect(readFileSync(join(outside, "README.md"), "utf8")).toBe("effective-beta\n");

  expect(o.cli(1, "check")).toContain("last sync did not complete");
  o.cli(0, "sync", "--packages");
  const checked = o.cli(1, "check");

  for (const name of ["dual", "bent", "cred", "linked", "away", "file"]) {
    expect(checked, name).toMatch(new RegExp(`^FAIL\\s+package repos: repos/${name}/ `, "m"));
  }
  expect(checked).toMatch(/^WARN\s+package repos: repos\/plain\/ is not a Git checkout of its own/m);
  expect(checked).not.toContain("s3cret");
  expect(checked).not.toMatch(/repos\/(beta|beta-side|relative)\//);

  // A plugin runs no Git: a folder without .git is no checkout.
  const text = await inventoryOf(o.dir);

  expect(text).toContain("- `repos/file/`: A file (not a checkout here)");
  expect(text).toContain("- `repos/plain/`: A plain folder (local only, not a checkout here)");
  expect(text).toContain("- `repos/beta/`: Beta\n");
});

test("a repos folder that is a link is no place for sync to write; verbose sync shows Git's progress as it comes", async () => {
  using o = await office("linked-root");
  const beta = upstream(o.root, "linked-root-beta");
  const elsewhere = join(o.root, "linked-root-elsewhere");

  mkdirSync(elsewhere);
  symlinkSync(elsewhere, o.path("repos"));
  o.select([{ name: "beta", description: "Beta", url: beta.url }]);
  expect(o.cli(1, "sync")).toContain("repos/beta/ is inside repos/, which is a link; sync writes only to folders of the office's own; not fetched");
  expect(readdirSync(elsewhere)).toEqual([]);

  // Without --verbose, Git says only what went wrong; with it, its progress shows under the item.
  rmSync(o.path("repos"));
  expect(o.cli(0, "sync")).not.toContain("Cloning into");
  o.select([{ name: "beta", description: "Beta", url: beta.url }, { name: "again", description: "Again", url: beta.url }]);
  expect(o.cli(0, "sync", "--verbose")).toContain("repos: repos/again/: Cloning into");
});
