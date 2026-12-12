import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { command, fixture, gitAt, pluginRemote, snapshot, write } from "./opencode-scope.fixture.ts";

test("a plugin checkout with no commit is refused before fetching, even with the declared origin, and exposes nothing", async () => {
  using f = await fixture();
  const plugin = join(f.dir, ".office/plugins/imported");
  // A required smudge filter fails on the last file, after index.js is written.
  const remote = pluginRemote(f, { ".gitattributes": "zz-last filter=fail\n", "index.js": command("exposed"), "zz-last": "last\n" });
  gitAt(f.dir, f.env, "init", "-q", plugin);
  gitAt(plugin, f.env, "remote", "add", "origin", remote);
  gitAt(plugin, f.env, "config", "filter.fail.smudge", "false");
  gitAt(plugin, f.env, "config", "filter.fail.required", "true");
  const before = snapshot(plugin);
  const report = await f.run(["sync"], 1);

  expect(report).toContain("existing plugin checkout has no commit; left unchanged. Move it aside");
  expect(report).not.toContain(remote);
  expect(snapshot(plugin)).toEqual(before);
  expect(existsSync(join(plugin, "index.js"))).toBe(false);
  expect(existsSync(join(plugin, ".git/FETCH_HEAD"))).toBe(false);
  expect(existsSync(join(f.dir, ".opencode/plugins/imported"))).toBe(false);

  // The same checkout where the plugin's link belongs is the office's own: it stays.
  const owner = join(f.dir, ".opencode/plugins/imported");
  renameSync(plugin, owner);
  const kept = snapshot(owner);
  expect(await f.run(["sync"], 1)).toContain(".opencode/plugins/imported is the office's own, kept; move it aside or rename the plugins: entry");
  expect(snapshot(owner)).toEqual(kept);
  expect(existsSync(plugin)).toBe(false);
}, 60_000);

test("first plugin delivery never replaces an owner's folder, even an empty one or one that appears mid-delivery", async () => {
  using f = await fixture();
  const plugin = join(f.dir, ".office/plugins/imported");
  const destination = join(f.dir, ".opencode/plugins/imported");
  const remote = pluginRemote(f, { "index.js": command("delivered") });
  const native = Bun.which("git", { PATH: f.env.PATH });

  if (!native) {
    throw new Error("git required for plugin checkout test");
  }
  const shim = join(f.home, "bin/git");
  const trace = join(f.home, "git.trace");
  const originalPath = f.env.PATH;
  // An owner's empty folder is refused before Git fetches anything, origin aside.
  write(shim, `#!/bin/sh\necho "$1" >> "${trace}"\nexec "${native}" "$@"\n`);
  chmodSync(shim, 0o755);
  write(trace, "");
  f.env.PATH = `${dirname(shim)}:${originalPath}`;
  mkdirSync(plugin, { recursive: true });
  chmodSync(plugin, 0o750);
  const owner = snapshot(plugin);
  expect(await f.run(["sync"], 1)).toContain("existing folder at the plugin destination kept; office sync clones only into a path that does not exist. Move it aside");
  expect(readFileSync(trace, "utf8").split("\n")).not.toContain("fetch");
  expect(snapshot(plugin)).toEqual(owner);
  f.env.PATH = originalPath;

  rmSync(plugin, { recursive: true });
  // An owner folder replaces the claim while Git fetches. It stays, with its inode and mode.
  const aside = join(f.home, "aside");
  const substitute = join(f.home, "substitute");
  write(shim, `#!/bin/sh\n"${native}" "$@" || exit $?\nif [ "$1" = fetch ]; then mv "${plugin}" "${aside}"; mkdir -m 750 "${plugin}"; stat -c %i "${plugin}" > "${substitute}"; fi\n`);
  f.env.PATH = `${dirname(shim)}:${originalPath}`;
  expect(await f.run(["sync"], 1)).toContain("cannot verify plugin checkout origin");
  expect(statSync(plugin).ino).toBe(Number(readFileSync(substitute, "utf8")));
  expect(statSync(plugin).mode & 0o777).toBe(0o750);
  expect(readdirSync(plugin)).toEqual([]);
  rmSync(plugin, { recursive: true });
  rmSync(aside, { recursive: true });

  // A file an owner puts inside the claim survives, and nothing is published around it.
  write(shim, `#!/bin/sh\n"${native}" "$@" || exit $?\nif [ "$1" = fetch ]; then echo owner > "${plugin}/owner.txt"; fi\n`);
  expect(await f.run(["sync"], 1)).toContain("plugin destination changed during delivery; kept what appeared there and published nothing");
  expect(readdirSync(plugin)).toEqual(["owner.txt"]);
  expect(readFileSync(join(plugin, "owner.txt"), "utf8")).toBe("owner\n");
  rmSync(plugin, { recursive: true });

  f.env.PATH = originalPath;
  await f.run(["sync"]);
  expect(gitAt(plugin, f.env, "rev-parse", "HEAD")).toBe(gitAt(remote, f.env, "rev-parse", "HEAD"));
  expect(readFileSync(join(plugin, "index.js"), "utf8")).toBe(command("delivered"));
  expect(readdirSync(join(f.dir, ".office/tmp"))).toEqual([]);
  expect(readlinkSync(destination)).toBe("../../.office/plugins/imported");
}, 60_000);
