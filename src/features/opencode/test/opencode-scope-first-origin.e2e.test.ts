import { expect, test } from "bun:test";
import { chmodSync, existsSync, readdirSync, readFileSync, readlinkSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fixture, gitAt, write } from "./opencode-scope.fixture.ts";

test("a first plugin clone verifies the effective origin before fetching and before checkout", async () => {
  using f = await fixture();
  const remote = join(f.home, "declared");
  const mirror = join(f.home, "unexpected");
  const plugin = join(f.dir, ".office/plugins/imported");
  const link = join(f.dir, ".opencode/plugins/imported");
  const trace = join(f.home, "git.trace");
  const shim = join(f.home, "bin/git");
  const native = Bun.which("git", { PATH: f.env.PATH });

  if (!native) {
    throw new Error("git required for plugin checkout test");
  }

  write(join(remote, "note"), "declared\n");
  gitAt(remote, f.env, "init", "-q");
  gitAt(remote, f.env, "add", "note");
  gitAt(remote, f.env, "commit", "-qm", "declared");
  write(join(mirror, "note"), "mirror\n");
  gitAt(mirror, f.env, "init", "-q");
  gitAt(mirror, f.env, "add", "note");
  gitAt(mirror, f.env, "commit", "-qm", "mirror");
  expect(gitAt(mirror, f.env, "rev-parse", "HEAD")).not.toBe(gitAt(remote, f.env, "rev-parse", "HEAD"));
  f.select(undefined, remote);

  // Record the transport boundary. Even a build missing the guard cannot import anything.
  write(shim, `#!/bin/sh\necho "$1" >> "${trace}"\ncase "$1" in fetch|checkout) exit 91;; esac\nexec "${native}" "$@"\n`);
  chmodSync(shim, 0o755);
  f.env.PATH = `${dirname(shim)}:${f.env.PATH}`;
  const rewrite = `url.${mirror}.insteadOf`;
  const policy = join(f.home, "plugin.gitconfig");
  gitAt(f.home, f.env, "config", "--file", policy, rewrite, remote);
  gitAt(f.home, f.env, "config", "--global", `includeIf.gitdir:${plugin}/.git.path`, policy);

  for (let attempt = 0; attempt < 2; attempt++) {
    write(trace, "");
    const report = await f.run(["sync"], 1);
    expect(readFileSync(trace, "utf8").split("\n")).not.toContain("fetch");
    expect(report).toContain("cannot verify plugin checkout origin");
    expect(report).not.toContain(remote);
    expect(report).not.toContain("unexpected");
    expect(existsSync(plugin)).toBe(false);
  }

  gitAt(f.home, f.env, "config", "--file", policy, "--unset", rewrite);
  // Change the configured origin only after a successful, ordinary local fetch.
  write(shim, `#!/bin/sh\ncase " $* " in *" checkout "*) echo checkout;; *) echo "$1";; esac >> "${trace}"\n"${native}" "$@" || exit $?\nif [ "$1" = fetch ]; then "${native}" remote set-url origin ../changed; fi\n`);
  write(trace, "");
  expect(await f.run(["sync"], 1)).toContain("cannot verify plugin checkout origin");
  const commands = readFileSync(trace, "utf8").split("\n");
  expect(commands).toContain("fetch");
  expect(commands).not.toContain("checkout");
  expect(existsSync(plugin)).toBe(false);

  // A checkout can write files and still exit nonzero. Nothing partial becomes a plugin.
  write(shim, `#!/bin/sh\n"${native}" "$@" || exit $?\ncase " $* " in *" checkout "*) echo 'https://hidden-user:hidden-pass@example.invalid' >&2; exit 92;; esac\n`);
  const failed = await f.run(["sync"], 1);
  expect(failed).toContain("plugin Git operation failed");
  expect(failed).not.toContain("hidden-");
  expect(existsSync(plugin)).toBe(false);
  expect(readdirSync(join(f.dir, ".office/tmp"))).toEqual([]);
  expect(existsSync(link)).toBe(false);

  rmSync(shim);
  await f.run(["sync"]);
  expect(gitAt(plugin, f.env, "rev-parse", "HEAD")).toBe(gitAt(remote, f.env, "rev-parse", "HEAD"));
  expect(readFileSync(join(plugin, "note"), "utf8")).toBe("declared\n");
  expect(readlinkSync(link)).toBe("../../.office/plugins/imported");
}, 60_000);
