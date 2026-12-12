import { expect, test } from "bun:test";
import { lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { command, fixture, gitAt, pluginRemote, snapshot } from "./opencode-scope.fixture.ts";

test("a Git-cloned plugin lives in .office/plugins, is linked after publication; a checkout where its link belongs stays", async () => {
  using f = await fixture();
  const remote = pluginRemote(f, { "index.js": command("cloned-v1") });
  const checkout = join(f.dir, ".office/plugins/imported");
  const link = join(f.dir, ".opencode/plugins/imported");
  // OpenCode doesn't notice a checkout appearing behind an existing link, so one made first is made again.
  mkdirSync(dirname(link), { recursive: true });
  symlinkSync("../../.office/plugins/imported", link);
  const dangling = lstatSync(link).ino;
  const first = await f.run(["sync"]);
  expect(first).toContain(".office/plugins/imported: cloned");
  expect(first).toContain("relinked .opencode/plugins/imported");
  expect(lstatSync(link).ino).not.toBe(dangling);
  expect(readlinkSync(link)).toBe("../../.office/plugins/imported");
  expect(readFileSync(join(link, "index.js"), "utf8")).toBe(command("cloned-v1"));
  const cloned = statSync(checkout).ino;

  rmSync(link);
  expect(await f.run(["check"], 1)).toContain("plugin imported is cloned but .opencode/plugins/imported doesn't link to it (office sync links it)");
  expect(await f.run(["sync"])).toContain("linked .opencode/plugins/imported");
  expect(statSync(checkout).ino).toBe(cloned);
  expect(await f.run(["opencode", "inspect"])).toContain("Office link to a Git clone (declared): .opencode/plugins/imported");

  // A real checkout where the link belongs, even one of this plugin's repository, is the office's own and stays.
  rmSync(link);
  gitAt(f.home, f.env, "clone", "-q", remote, link);
  const owner = snapshot(link);
  expect(await f.run(["sync"], 1)).toContain(".opencode/plugins/imported is the office's own, kept; move it aside or rename the plugins: entry");
  expect(snapshot(link)).toEqual(owner);
}, 60_000);
