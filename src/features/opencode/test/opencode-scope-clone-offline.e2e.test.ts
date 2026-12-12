import { expect, test } from "bun:test";
import { existsSync, readFileSync, readlinkSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { command, fixture, gitAt, pluginRemote, write } from "./opencode-scope.fixture.ts";

test("an existing clone is linked before it is fetched, so an unreachable remote leaves an unlinked checkout linked; withdrawn clones are unlinked and listed, never deleted", async () => {
  using f = await fixture();
  const remote = pluginRemote(f, { "index.js": command("cloned-v1") });
  const checkout = join(f.dir, ".office/plugins/imported");
  const link = join(f.dir, ".opencode/plugins/imported");

  // A checkout in .office/plugins/ with local work, not yet linked, is linked as it is while the
  // remote can't be reached.
  await f.run(["sync", "--packages"]);
  gitAt(f.home, f.env, "clone", "-q", remote, checkout);
  write(join(checkout, "untracked-note"), "kept\n");
  const cloned = statSync(checkout).ino;
  expect(await f.run(["check"], 1)).toContain("plugin imported is cloned but .opencode/plugins/imported doesn't link to it (office sync links it)");
  renameSync(remote, `${remote}.away`);
  const offline = await f.run(["sync"], 1);
  expect(offline).toContain("linked .opencode/plugins/imported");
  expect(offline).toContain("plugin Git operation failed");
  expect(readlinkSync(link)).toBe("../../.office/plugins/imported");
  expect(statSync(checkout).ino).toBe(cloned);
  expect(readFileSync(join(checkout, "untracked-note"), "utf8")).toBe("kept\n");

  renameSync(`${remote}.away`, remote);

  // A checkout that isn't provably this plugin's isn't linked before the fetch either.
  rmSync(link);
  gitAt(checkout, f.env, "remote", "set-url", "origin", join(f.home, "elsewhere"));
  expect(await f.run(["sync"], 1)).toContain("cannot verify plugin checkout origin");
  expect(existsSync(link)).toBe(false);
  gitAt(checkout, f.env, "remote", "set-url", "origin", remote);
  await f.run(["sync"]);

  // Withdrawn: sync unlinks the checkout but keeps it; check lists it with the path to remove.
  f.select();
  await f.run(["sync"]);
  const health = await f.run(["check"], 1);
  expect(health).toContain(".office/plugins/imported is a checkout no plugins: entry declares");
  expect(health).toContain("remove .office/plugins/imported");
  expect(existsSync(join(checkout, ".git"))).toBe(true);

  expect(existsSync(link)).toBe(false);

  // The name selected again with another repository: refused, naming the folder to move aside.
  const other = join(f.home, "other");
  gitAt(f.home, f.env, "clone", "-q", "--bare", remote, other);
  f.select(undefined, other);
  expect(await f.run(["sync"], 1)).toContain("If .office/plugins/imported is an earlier checkout of another repository, move it aside");
  expect(existsSync(link)).toBe(false);
}, 60_000);
