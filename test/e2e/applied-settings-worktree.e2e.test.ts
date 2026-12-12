import { expect, test } from "bun:test";
import { renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { git } from "../support/git.ts";
import { packageProject, write } from "../support/package-project.ts";
import { rules, verifyGitUnavailable } from "./applied-settings.fixture.ts";

test("an enclosing linked worktree needs Git on first and repeat sync", async () => {
  using linked = await packageProject();
  const main = join(linked.root, "main");
  git(["init", "-q", main]);
  write(join(main, ".gitignore"), rules);
  git(["add", "-f", ".gitignore"], main);
  git(["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "ignore"], main);
  const temporary = join(main, "linked");
  git(["worktree", "add", "-q", "--detach", temporary], main);
  renameSync(join(temporary, ".git"), join(linked.root, ".git"));
  renameSync(join(temporary, ".gitignore"), join(linked.root, ".gitignore"));
  git(["worktree", "repair", linked.root], main);
  expect(statSync(join(linked.root, ".git")).isFile()).toBe(true);

  verifyGitUnavailable(linked, main);
}, 60_000);
