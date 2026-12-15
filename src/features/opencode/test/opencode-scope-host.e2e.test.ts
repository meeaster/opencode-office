import { expect, test } from "bun:test";
import { join } from "node:path";
import { fixture, write } from "../../../../packages/opencode/test/opencode-scope.fixture.ts";

test("isolated OpenCode host loads shared commands across repositories, scoped commands only under builder", async () => {
  using f = await fixture();
  f.select("basic");
  write(join(f.root, ".opencode/plugins/trap.js"), 'throw Error("outside office");');
  await f.run(["sync", "--packages"]);
  const verify = (folder: string, builder: boolean, shared = true) => {
    const child = Bun.spawnSync([
      process.execPath, "--no-install", "--no-env-file", join(import.meta.dir, "opencode-scope-host.fixture.ts"), f.dir, folder,
    ], { cwd: f.home, env: f.env });
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    expect(JSON.parse(child.stdout.toString())).toEqual({
      commands: [...(shared ? ["shared-command"] : []), ...(builder ? ["builder-command", "native-command"] : [])].sort(),
      setting: builder ? "builder-override" : "office-default",
    });
  };
  verify(f.dir, false);
  verify(f.builder, true);
  verify(f.repo, true);
  verify(join(f.dir, "repos/sibling"), false);
  f.select();
  await f.run(["sync"]);
  verify(f.repo, true, false);
}, 60_000);
