import { expect, test } from "bun:test";
import { mkdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { command, fixture, pluginRemote, write } from "./opencode-scope.fixture.ts";

test("isolated OpenCode host loads shared and cloned commands across repositories, scoped commands only under builder", async () => {
  using f = await fixture();
  const remote = pluginRemote(f, { "index.js": command("cloned-command") });
  f.select("basic", remote);
  write(join(f.root, ".opencode/plugins/trap.js"), 'throw Error("outside office");');
  await f.run(["sync"]);
  await f.run(["sync", "--packages"]);
  const verify = (folder: string, builder: boolean, shared = true) => {
    const child = Bun.spawnSync([
      process.execPath, "--no-install", "--no-env-file", join(import.meta.dir, "opencode-scope-host.fixture.ts"), f.dir, folder,
    ], { cwd: f.home, env: f.env });
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    expect(JSON.parse(child.stdout.toString())).toEqual({
      commands: [...(shared ? ["cloned-command", "shared-command"] : []), ...(builder ? ["builder-command", "native-command"] : [])].sort(),
      setting: builder ? "builder-override" : "office-default",
    });
  };
  verify(f.dir, false);
  verify(f.builder, true);
  verify(f.repo, true);
  verify(join(f.dir, "repos/sibling"), false);
  rmSync(join(f.dir, ".opencode/plugins/imported"));
  renameSync(remote, remote + ".away");
  expect(await f.run(["sync"], 1)).toContain("plugin Git operation failed");
  const fresh = join(f.dir, "repos/sibling/after-offline-sync");
  mkdirSync(fresh);
  verify(fresh, false);
  verify(f.builder, true);
  f.select();
  await f.run(["sync"]);
  verify(f.repo, true, false);
}, 60_000);
