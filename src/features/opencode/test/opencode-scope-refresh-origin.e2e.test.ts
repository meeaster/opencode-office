import { expect, test } from "bun:test";
import { chmodSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { command, fixture, gitAt, write } from "./opencode-scope.fixture.ts";

test("a plugin checkout with the wrong origin is not cleaned, fetched or force-checked-out", async () => {
  using f = await fixture();
  const remote = join(f.home, "original");
  const plugin = join(f.dir, ".office/plugins/imported");
  write(join(remote, "index.js"), command("original"));
  const git = (...args: Array<string>) => gitAt(remote, f.env, ...args);
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "original");
  f.select(undefined, remote);
  await f.run(["sync"]);
  write(join(remote, "index.js"), command("changed-upstream"));
  git("commit", "-qam", "advance");
  write(join(plugin, "index.js"), "// owner edits");
  const head = gitAt(plugin, f.env, "rev-parse", "HEAD");
  const fetched = readFileSync(join(plugin, ".git/FETCH_HEAD"));
  f.select(undefined, join(f.home, "different"));
  expect(await f.run(["sync"], 1)).toContain("cannot verify plugin checkout origin");
  expect(gitAt(plugin, f.env, "rev-parse", "HEAD")).toBe(head);
  expect(readFileSync(join(plugin, "index.js"), "utf8")).toBe("// owner edits");
  f.select(undefined, remote);
  gitAt(plugin, f.env, "config", `url.${f.home}/different.insteadOf`, remote);
  expect(await f.run(["sync"], 1)).toContain("cannot verify plugin checkout origin");
  expect(readFileSync(join(plugin, "index.js"), "utf8")).toBe("// owner edits");
  expect(readFileSync(join(plugin, ".git/FETCH_HEAD"))).toEqual(fetched);
  expect(gitAt(plugin, f.env, "rev-parse", "HEAD")).toBe(head);
  gitAt(plugin, f.env, "config", "--unset", `url.${f.home}/different.insteadOf`);
  // A real fetch can wait. Change only the fixture's origin after fetching, before --force.
  const gitPath = Bun.which("git", { PATH: f.env.PATH });

  if (!gitPath) {
    throw new Error("git required for plugin checkout test");
  }
  const shim = join(f.home, "bin/git");
  write(shim, `#!/bin/sh\n"${gitPath}" "$@" || exit $?\nif [ "$1" = fetch ]; then "${gitPath}" remote set-url origin ../different; fi\n`);
  chmodSync(shim, 0o755);
  const originalPath = f.env.PATH;
  f.env.PATH = `${dirname(shim)}:${originalPath}`;
  expect(await f.run(["sync"], 1)).toContain("cannot verify plugin checkout origin");
  f.env.PATH = originalPath;
  expect(gitAt(plugin, f.env, "rev-parse", "HEAD")).toBe(head);
  expect(readFileSync(join(plugin, "index.js"), "utf8")).toBe("// owner edits");
  gitAt(plugin, f.env, "remote", "set-url", "origin", remote);
  await f.run(["sync"]);
  expect(gitAt(plugin, f.env, "rev-parse", "HEAD")).toBe(git("rev-parse", "HEAD"));
  rmSync(plugin, { recursive: true });
  gitAt(f.dir, f.env, "init", "-q", plugin);
  gitAt(plugin, f.env, "remote", "add", "origin", `${f.home}/different`);
  const config = readFileSync(join(plugin, ".git/config"));
  expect(await f.run(["sync"], 1)).toContain("cannot verify plugin checkout origin");
  expect(readFileSync(join(plugin, ".git/config"))).toEqual(config);
}, 60_000);
