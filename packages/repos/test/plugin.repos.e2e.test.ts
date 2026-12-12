import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "../../../test/support/git.ts";
import { commitProject as commit } from "../../../test/support/typed-project.ts";
import { office, upstream, state } from "./plugin.repos.fixture.ts";

setDefaultTimeout(60_000);

test("full sync clones at the declared ref and then only fetches; a wrong origin or unreachable remote fails alone, never fetched; local-only checkouts and package-only operations run no Git", async () => {
  using o = await office("checkouts");
  const alpha = upstream(o.root, "alpha", true);
  const beta = upstream(o.root, "beta");
  const other = upstream(o.root, "other");

  // An existing checkout of another repository where `wrong` goes, and the owner's local-only checkout.
  git(["clone", "-q", other.url, o.path("repos/wrong")]);
  git(["init", "-q", "-b", "main", o.path("repos/notes")]);
  writeFileSync(o.path("repos/notes/today.md"), "notes\n");
  o.select([
    { name: "alpha", description: "The alpha project", url: alpha.url, ref: "release" },
    { name: "beta", description: "The beta project", url: beta.url },
    { name: "gone", description: "Unreachable", url: `file://${o.root}/absent.git` },
    { name: "wrong", description: "Declared elsewhere", url: beta.url },
    { name: "notes", description: "Local notes" },
    { name: "life", description: "Personal planning" },
  ]);
  o.calls();

  const first = o.cli(1, "sync");
  const firstCalls = o.calls();

  expect(first).toContain(`FAILED package repos: repos/gone/: fatal: '${o.root}/absent.git' does not appear to be a git repository`);
  expect(first).toContain(`FAILED package repos: repos/wrong/: repos/wrong/ has origin ${other.url}, not the declared ${beta.url}; not fetched, and left as it is`);
  expect(first).toContain("repos: repos/alpha/: cloned at release");
  expect(first).toContain("repos: repos/beta/: cloned");
  // The reference completes beside the failures.
  expect(existsSync(o.path("references/manual/README.md"))).toBe(true);
  expect(state(o.path("repos/alpha"))).toMatchObject({ branch: "release", head: git(["rev-parse", "release"], alpha.work) });
  expect(git(["symbolic-ref", "--short", "HEAD"], o.path("repos/beta"))).toBe("main");
  // The wrong origin is read, never fetched; local-only checkouts, present or missing, run no Git at all.
  expect(o.touching(firstCalls, o.path("repos/wrong")).map(line => line.split(" ")[1])).toEqual(["rev-parse", "rev-parse", "config"]);
  expect(o.touching(firstCalls, o.path("repos/notes"))).toEqual([]);
  expect(o.touching(firstCalls, o.path("repos/life"))).toEqual([]);
  expect(existsSync(o.path("repos/life"))).toBe(false);
  expect(git(["remote"], o.path("repos/notes"))).toBe("");

  // The owner's work in a checkout: a staged edit, an unstaged one and an untracked file.
  const checkout = o.path("repos/alpha");

  writeFileSync(join(checkout, "README.md"), "staged\n");
  git(["add", "README.md"], checkout);
  writeFileSync(join(checkout, "RELEASE.md"), "unstaged\n");
  writeFileSync(join(checkout, "local.txt"), "untracked\n");
  const before = state(checkout);

  // Upstream moves ahead on the checked-out branch.
  writeFileSync(join(alpha.work, "RELEASE.md"), "upstream\n");
  const moved = commit(alpha.work);

  git(["push", "-q", "origin", "release"], alpha.work);
  const second = o.cli(1, "sync");

  expect(second).toContain("repos: repos/alpha/: fetched; 1 new upstream commit not merged");
  expect(git(["rev-parse", "origin/release"], checkout)).toBe(moved);
  expect(state(checkout)).toEqual(before);
  expect(o.touching(o.calls(), o.path("repos/wrong")).some(line => / fetch\b/.test(line))).toBe(false);

  // Package-only operations touch no checkout.
  o.cli(0, "sync", "--packages");
  o.cli(0, "packages", "update");
  expect(o.touching(o.calls(), o.path("repos"))).toEqual([]);

  const checked = o.cli(1, "check");

  expect(checked).toMatch(/^WARN\s+package repos: repos\/life\/ is missing; it is local only, so sync doesn't create it/m);
  expect(checked).toMatch(/^FAIL\s+package repos: repos\/wrong\/ has origin /m);
  expect(checked).not.toContain("repos/notes/");
  expect(o.touching(o.calls(), o.path("repos")).some(line => / (fetch|clone)\b/.test(line))).toBe(false);
});
