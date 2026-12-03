// What office check says about the office's worktrees: whether Git ignores worktrees/, and the
// worktrees of the checkouts under repos/ that are left behind. It reads Git and changes nothing.
import { isAbsolute, join, relative } from "node:path";
import { Effect, FileSystem, Stream } from "effect";
import type { PlatformError } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

/** The office-relative folder the worktrees go in. */
export const folder = "worktrees";

const text = (stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>) => Stream.mkString(Stream.decodeText(stream));

/** Git's exit status and output; status undefined when Git couldn't run. */
const git = Effect.fnUntraced(function* (cwd: string, args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  return yield* Effect.scoped(Effect.gen(function* () {
    const child = yield* spawner.spawn(ChildProcess.make("git", args, { cwd, env: { GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" }, extendEnv: true, stdin: "ignore", stdout: "pipe", stderr: "ignore" }));
    const [stdout, status] = yield* Effect.all([text(child.stdout), child.exitCode], { concurrency: "unbounded" });

    return { status: status as number | undefined, stdout };
  })).pipe(Effect.orElseSucceed(() => ({ status: undefined as number | undefined, stdout: "" })));
});

/** A warning when the office is a Git repository whose rules don't ignore worktrees/. */
export const unignored = Effect.fn("worktrees.unignored")(function* (office: string) {
  const fs = yield* FileSystem.FileSystem;

  if (!(yield* fs.exists(join(office, ".git")).pipe(Effect.orElseSucceed(() => false)))) {
    return [];
  }
  const ignored = yield* git(office, ["check-ignore", "--quiet", "--no-index", "--", `${folder}/checkout/file`]);

  return ignored.status === 1 ? [`${folder}/ is not ignored by the office's Git rules, so its worktrees could be committed into the office; add /${folder}/ to .gitignore`] : [];
});

type Listed = { path: string; branch?: string; prunable: boolean; locked: boolean };

/** `word` as one shell word: as it is when it needs no quoting, else single-quoted. */
const quoted = (word: string) => /^[\w./@:+-]+$/.test(word) ? word : `'${word.replaceAll("'", String.raw`'\''`)}'`;

/** `git worktree list --porcelain`, without the main worktree. */
function linked(porcelain: string): Array<Listed> {
  return porcelain.split("\n\n").map(block => block.split("\n")).filter(lines => lines[0]?.startsWith("worktree ")).slice(1).map(lines => {
    const branch = lines.find(line => line.startsWith("branch refs/heads/"));

    return {
      path: lines[0]!.slice("worktree ".length),
      branch: branch?.slice("branch refs/heads/".length),
      prunable: lines.some(line => line.startsWith("prunable")),
      locked: lines.some(line => line === "locked" || line.startsWith("locked ")),
    };
  });
}

/**
 * For each repository with a checkout under repos/, once however many of its worktrees are there: a
 * worktree whose folder is gone, and a clean, unlocked one whose branch is merged into the remote's
 * default branch, each with the command that cleans it up. A checkout under repos/ is never one.
 */
export const leftovers = Effect.fn("worktrees.leftovers")(function* (office: string) {
  const fs = yield* FileSystem.FileSystem;
  const repos = join(office, "repos");
  const names = yield* fs.readDirectory(repos).pipe(Effect.orElseSucceed(() => [] as Array<string>));
  const shown = (path: string) => {
    const inside = relative(office, path);

    return inside.startsWith("..") || isAbsolute(inside) ? path : inside;
  };
  const warnings: Array<string> = [];
  const checkouts = new Map<string, string>();

  for (const name of names.sort()) {
    const checkout = join(repos, name);

    if (!(yield* fs.exists(join(checkout, ".git")).pipe(Effect.orElseSucceed(() => false)))) {
      continue;
    }
    const real = yield* fs.realPath(checkout).pipe(Effect.orElseSucceed(() => checkout));

    checkouts.set(real, name);
  }

  const seen = new Set<string>();

  for (const name of checkouts.values()) {
    const checkout = join(repos, name);
    const common = yield* git(checkout, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);

    if (common.status !== 0 || seen.has(common.stdout.trim())) {
      continue;
    }
    seen.add(common.stdout.trim());
    const list = yield* git(checkout, ["worktree", "list", "--porcelain"]);

    if (list.status !== 0) {
      continue;
    }
    // Looked up once, and only when a worktree's branch could be merged into it.
    const defaultBranch = yield* Effect.cached(git(checkout, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]).pipe(
      Effect.map(head => head.status === 0 ? head.stdout.trim() : undefined),
    ));
    const command = `git -C ${quoted(`repos/${name}`)}`;

    for (const worktree of linked(list.stdout)) {
      if (checkouts.has(worktree.path)) {
        continue;
      }
      const where = shown(worktree.path);

      if (worktree.prunable) {
        const there = yield* fs.exists(worktree.path).pipe(Effect.orElseSucceed(() => true));

        warnings.push(there
          ? `repos/${name} lists a worktree at ${where} that Git can't use, though its folder is there; inspect it`
          : `repos/${name} lists a worktree at ${where} whose folder is gone; run ${command} worktree prune`);
        continue;
      }

      if (worktree.branch === undefined || worktree.locked) {
        continue;
      }
      const base = yield* defaultBranch;

      if (base === undefined) {
        continue;
      }
      const merged = yield* git(checkout, ["merge-base", "--is-ancestor", `refs/heads/${worktree.branch}`, base]);

      if (merged.status !== 0) {
        continue;
      }
      // A worktree with changes is still in use, and git worktree remove would refuse it.
      const status = yield* git(worktree.path, ["status", "--porcelain"]);

      if (status.status !== 0 || status.stdout.trim() !== "") {
        continue;
      }
      warnings.push(`${where}: branch ${worktree.branch} is merged into ${base}; remove it with ${command} worktree remove ${quoted(worktree.path)}`);
    }
  }

  return warnings;
});
