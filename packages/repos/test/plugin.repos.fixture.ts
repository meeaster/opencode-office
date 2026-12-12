import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "../../../test/support/git.ts";
import { commitProject as commit, standardProgram, typedProject } from "../../../test/support/typed-project.ts";
import { toolPath } from "../../../src/tool.ts";
import type { Entry } from "../settings.ts";
import { promptEntries } from "../../../test/support/plugin.prompt.ts";

/** A bare upstream with a commit on main and, when asked, a `release` branch one commit ahead; its work tree pushes to it. */
export function upstream(root: string, name: string, release = false) {
  const work = join(root, `${name}-work`);
  const bare = join(root, `${name}.git`);

  mkdirSync(work, { recursive: true });
  git(["init", "-q", "-b", "main", work]);
  writeFileSync(join(work, "README.md"), `${name}\n`);
  commit(work);

  if (release) {
    git(["checkout", "-q", "-b", "release"], work);
    writeFileSync(join(work, "RELEASE.md"), "release\n");
    commit(work);
  }

  git(["clone", "-q", "--bare", work, bare]);
  git(["remote", "add", "origin", bare], work);

  return { url: `file://${bare}`, work };
}

/** The `repos` entry the office's installed repos plugin attaches to a session in `folder`, or "" for none. */
export async function inventoryOf(dir: string, folder = dir) {
  delete require.cache[require.resolve(join(dir, ".opencode/plugins/repos/index.js"))];
  return (await promptEntries(join(dir, "../bin"), dir, folder, ["repos"])).repos ?? "";
}

/** Commands run in `folder` or naming it. */
const touching = (lines: Array<string>, folder: string) => lines.filter(line => line.startsWith(`${folder} `) || line.startsWith(`${folder}/`) || line.includes(` ${folder}`));

/** An office selecting repos with `entries`, beside a reference; every Git command is logged with its folder. */
export async function office(name: string) {
  const f = await typedProject({ withInstaller: name === "checkouts" });
  Object.assign(f.env, { EXECUTOR_PORT: "1" });
  if (name === "checkouts") {
    f.write("package.json", f.read("package.json").replace(/#[a-f0-9]{40}/, "#main"));
    f.cli(0, "install", "--resolve");
  }
  const log = join(f.home, "git.log");
  const manual = upstream(f.root, `${name}-manual`);
  symlinkSync(toolPath("node_modules"), join(f.root, "node_modules"));
  symlinkSync(f.exe, join(f.bin, "office"));
  writeFileSync(join(f.bin, "git"), `#!/bin/sh\necho "$PWD $*" >> "${log}"\nexec /usr/bin/git "$@"\n`, { mode: 0o755 });

  const select = (entries?: ReadonlyArray<Entry>) => {
    const options = { references: { entries: [{ name: "manual", url: manual.url, ref: "main", description: "A reference" }] } };
    f.write("office.ts", standardProgram(
      entries ? 'import { Repos } from "@office/core/repos";' : "",
      entries ? `yield* Repos({ entries: ${JSON.stringify(entries)} });` : "",
      JSON.stringify(options),
    ));
  };

  /** The Git commands since the last call, each `<folder> <args>`. */
  const calls = () => {
    const lines = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : [];

    rmSync(log, { force: true });

    return lines;
  };

  return { ...f, manual, select, calls, touching, path: (relative: string) => join(f.dir, relative) };
}

/** Everything Git records about a checkout's local state: HEAD, branch, index, changes and file contents. */
export function state(dir: string) {
  return {
    head: git(["rev-parse", "HEAD"], dir),
    branch: git(["symbolic-ref", "--short", "HEAD"], dir),
    index: git(["ls-files", "--stage"], dir),
    status: git(["status", "--porcelain", "--untracked-files=all"], dir),
    files: Object.fromEntries(["README.md", "RELEASE.md", "local.txt"].map(file => [file, existsSync(join(dir, file)) ? readFileSync(join(dir, file), "utf8") : null])),
  };
}
