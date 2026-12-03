import { afterEach, beforeEach, expect, test } from "bun:test";
import type { BunServices } from "@effect/platform-bun/BunServices";
import { Effect, Exit } from "effect";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { git } from "../support/git.ts";
import { highestTag } from "../../sdk/git-tags.ts";
import { resolveRef, resolveTrack } from "../../src/track.ts";
import { run, runExit } from "../support/effect.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "office-track-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.com"];

/** The OfficeError message a lookup fails with. */
async function failure(lookup: Effect.Effect<unknown, { readonly _tag: string; readonly message: string }, BunServices>) {
  const exit = await runExit(Effect.flip(lookup));

  if (!Exit.isSuccess(exit)) {
    throw new Error("the lookup didn't fail with a typed error");
  }
  expect(exit.value._tag).toBe("OfficeError");

  return exit.value.message;
}

test("a tag pattern picks the highest stable version, not the newest push, and ignores prereleases and other majors", () => {
  const tags = ["v2.10.0", "v2.9.0", "v2.11.0-rc.1", "v20.0.0", "v3.0.0", "v2.1", "v2.1.0.1", "v2.01.0", "x2.99.0"].map((name, index) => ({ name, commit: String(index) }));

  expect(highestTag("v2.*", tags)).toEqual({ tag: { name: "v2.10.0", commit: "0" }, matched: 2 });
  expect(highestTag("v*", tags)?.tag.name).toBe("v20.0.0");
  expect(highestTag("v9.*", tags)).toBeUndefined();
  expect(highestTag("release-*", [{ name: "release-1.2.3", commit: "a" }, { name: "release-1.10.0", commit: "b" }])?.tag.commit).toBe("b");
  // Two names for one version: the first in sort order, whatever order they come in.
  expect(highestTag("*", [{ name: "v1.0.0", commit: "b" }, { name: "1.0.0", commit: "a" }])?.tag.name).toBe("1.0.0");
});

test("a failed package track lookup redacts credentials before shortening the Git command", async () => {
  const credential = `fixture-user:${"p".repeat(200)}`;
  const source = `https://${credential}@example.invalid/package.git`;

  expect(await failure(resolveTrack(source, "main"))).toMatch(/^Command failed: git ls-remote --heads https:\/\/\*\*\*@example\.invalid\/package\.git/);
});

test("a branch resolves to its commit and a pattern or untracked ref to the commit an annotated tag points at, through git ls-remote", async () => {
  const repo = join(dir, "repo");

  mkdirSync(repo);
  git(["init", "--quiet", "--initial-branch", "main", repo]);
  writeFileSync(join(repo, "file"), "one\n");
  git(["add", "."], repo);
  git([...identity, "commit", "--quiet", "-m", "one"], repo);

  const first = git(["rev-parse", "HEAD"], repo);

  git([...identity, "tag", "-a", "v1.2.0", "-m", "annotated"], repo);
  writeFileSync(join(repo, "file"), "two\n");
  git([...identity, "commit", "--quiet", "-am", "two"], repo);
  git(["tag", "v1.10.0-beta.1"], repo);

  expect(await run(resolveTrack(repo, "main"))).toEqual({ commit: git(["rev-parse", "HEAD"], repo), via: "branch main" });
  expect(await run(resolveTrack(repo, "v1.*"))).toEqual({ commit: first, via: "tag v1.2.0, the highest of 1 stable tag matching v1.*" });
  expect(await failure(resolveTrack(repo, "v2.*"))).toContain("no stable SemVer tag");
  expect(await failure(resolveTrack(repo, "develop"))).toContain("has no branch develop");

  // An untracked ref: a tag before a branch of the same name, as git fetch prefers.
  git(["branch", "v1.2.0"], repo);
  expect(await run(resolveRef(repo, "v1.2.0"))).toEqual({ commit: first, via: "tag v1.2.0" });
  expect(await run(resolveRef(repo, "main"))).toEqual({ commit: git(["rev-parse", "HEAD"], repo), via: "branch main" });
  expect(await failure(resolveRef(repo, "develop"))).toContain("has no tag or branch develop");

  // A qualified ref names one kind, and an annotated tag is peeled to its commit however it's named.
  const head = git(["rev-parse", "HEAD"], repo);

  for (const ref of ["refs/tags/v1.2.0", "tags/v1.2.0"]) {
    expect(await run(resolveRef(repo, ref))).toEqual({ commit: first, via: "tag v1.2.0" });
  }

  for (const ref of ["refs/heads/v1.2.0", "heads/v1.2.0"]) {
    expect(await run(resolveRef(repo, ref))).toEqual({ commit: head, via: "branch v1.2.0" });
  }
  expect(await failure(resolveRef(repo, "tags/main"))).toContain("has no tag main");
});
