// The worktrees package: what sync delivers, and what check says about the office's worktrees.
import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { run } from "../../../test/support/effect.ts";
import { sharedToolsLock } from "../../../test/support/test-package.ts";
import { syncUnit, writeUnit } from "../../../test/support/typed-unit.ts";
import { leftovers } from "../leftovers.ts";
import definition from "../office.ts";
import { fakeMachine } from "../../../test/support/host-machine.ts";

const scratch: Array<string> = [];

afterEach(() => {
  for (const dir of scratch.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function temporary() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "worktrees-package-")));

  scratch.push(dir);

  return dir;
}

const git = (cwd: string, ...args: Array<string>) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "init.defaultBranch=main", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

const check = (dir: string) => run(definition.check!({
  office: { dir, name: "test", launcher: "office" },
  machineData: join(dir, "runtime/data/worktrees"),
  settings: {},
  entries: () => [],
  host: { timers: { set: () => Effect.succeed([]), clear: () => Effect.succeed([]), status: () => Effect.succeed([]) } },
  machine: fakeMachine(),
}));

test("sync delivers the plugin and sets worktree.directory to the office's worktrees/ for the managed server", async () => {
  const root = temporary();
  const dir = join(root, "office");
  writeUnit(dir, {
    standard: { opencode: { server: { url: "http://127.0.0.1:49374" } } },
    imports: 'import { Worktrees } from "@office/core/worktrees";',
    program: "yield* Worktrees();",
  });
  writeFileSync(join(dir, "office.lock"), sharedToolsLock("  core:bun: { version: 1.4.4 }"));
  await syncUnit(dir);
  expect(readFileSync(join(dir, ".opencode/plugins/worktrees/index.js"), "utf8")).toContain("# Worktrees");
  expect(JSON.parse(readFileSync(join(root, "state/data/opencode/config.json"), "utf8"))).toEqual({ worktree: { directory: join(dir, "worktrees") } });
});

test("check warns while worktrees/ isn't ignored, and not once it is", async () => {
  const dir = temporary();

  git(dir, "init", "--quiet");
  expect(await check(dir)).toEqual([{ level: "warning", message: "worktrees/ is not ignored by the office's Git rules, so its worktrees could be committed into the office; add /worktrees/ to .gitignore" }]);

  writeFileSync(join(dir, ".gitignore"), "/worktrees/\n");
  expect(await check(dir)).toEqual([]);
});

test("check names a clean, unlocked worktree whose branch is merged, one whose folder is gone and one Git can't use, quoting their cleanup commands, skips checkouts under repos/, and removes nothing", async () => {
  const dir = temporary();
  const origin = join(dir, "origin.git");
  const checkout = join(dir, "repos/app");

  git(dir, "init", "--quiet", "--bare", origin);
  mkdirSync(join(dir, "repos"));
  git(dir, "clone", "--quiet", origin, checkout);
  git(checkout, "commit", "--quiet", "--allow-empty", "-m", "first");
  git(checkout, "push", "--quiet", "origin", "main");
  git(checkout, "remote", "set-head", "origin", "--auto");

  const at = (name: string) => join(dir, "worktrees", name);

  git(checkout, "worktree", "add", "--quiet", "-b", "merged", at("app-merged"));
  git(checkout, "worktree", "add", "--quiet", "-b", "busy", at("app-busy"));
  writeFileSync(join(at("app-busy"), "draft.txt"), "in progress\n");
  git(checkout, "worktree", "add", "--quiet", "-b", "open", at("app-open"));
  git(at("app-open"), "commit", "--quiet", "--allow-empty", "-m", "unmerged");
  git(checkout, "worktree", "add", "--quiet", "-b", "gone", join(dir, "scratch/app-gone"));
  rmSync(join(dir, "scratch/app-gone"), { recursive: true });
  git(checkout, "worktree", "add", "--quiet", "-b", "kept", at("app-kept"));
  git(checkout, "worktree", "lock", at("app-kept"));
  git(checkout, "worktree", "add", "--quiet", "-b", "side", join(dir, "repos/app-side"));
  git(checkout, "worktree", "add", "--quiet", "-b", "broken", at("app-broken"));
  rmSync(join(at("app-broken"), ".git"));
  git(checkout, "worktree", "add", "--quiet", "-b", "spaced", at("app it's"));

  expect(await check(dir)).toEqual([
    { level: "warning", message: "repos/app lists a worktree at scratch/app-gone whose folder is gone; run git -C repos/app worktree prune" },
    { level: "warning", message: `worktrees/app it's: branch spaced is merged into origin/main; remove it with git -C repos/app worktree remove '${at("app it")}'\\''s'` },
    { level: "warning", message: "repos/app lists a worktree at worktrees/app-broken that Git can't use, though its folder is there; inspect it" },
    { level: "warning", message: `worktrees/app-merged: branch merged is merged into origin/main; remove it with git -C repos/app worktree remove ${at("app-merged")}` },
  ]);
  expect(existsSync(at("app-merged"))).toBe(true);
  expect(git(checkout, "worktree", "list")).toContain("app-gone");
});

test("check asks a repository for its default branch only when a worktree could be merged, at most once, and still reports gone folders without one", async () => {
  const dir = temporary();
  const repo = (name: string) => {
    const checkout = join(dir, "repos", name);

    mkdirSync(checkout, { recursive: true });
    git(checkout, "init", "--quiet");
    git(checkout, "commit", "--quiet", "--allow-empty", "-m", "first");

    return checkout;
  };

  repo("alone");
  const gone = repo("gone");

  git(gone, "worktree", "add", "--quiet", "-b", "gone", join(dir, "worktrees/gone-gone"));
  rmSync(join(dir, "worktrees/gone-gone"), { recursive: true });
  const many = repo("many");

  git(many, "worktree", "add", "--quiet", "-b", "one", join(dir, "worktrees/many-one"));
  git(many, "worktree", "add", "--quiet", "-b", "two", join(dir, "worktrees/many-two"));

  const lookups: Array<string> = [];
  const warnings = await run(Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    return yield* leftovers(dir).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, {
      ...spawner,
      spawn: command => {
        if (ChildProcess.isStandardCommand(command) && command.args.includes("refs/remotes/origin/HEAD")) {
          lookups.push(String(command.options.cwd));
        }

        return spawner.spawn(command);
      },
    }));
  }));

  expect(warnings).toEqual(["repos/gone lists a worktree at worktrees/gone-gone whose folder is gone; run git -C repos/gone worktree prune"]);
  expect(lookups).toEqual([join(dir, "repos/many")]);
});
