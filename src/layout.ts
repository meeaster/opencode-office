// What an office's folders should hold: plugin clones and separate checkouts.
import { join } from "node:path";

import { Effect, FileSystem } from "effect";

import { runGit } from "./git.ts";
import { OfficeError } from "./office-error.ts";
import type { Office } from "./office.ts";
import { pluginClones } from "./features/opencode/delivery.ts";

export type Clone = { name: string; url: string; ref?: string; kind: "plugin"; dir: string };

/** Every plugin clone office.ts declares, with the folder it belongs in. */
export function clones(office: Office): Array<Clone> {
  return pluginClones(office);
}

/**
 * Root folders that hold checkouts and files of their own, which the office's repository must
 * never commit: working repositories and scratch work, whether or not a package manages them.
 */
export const separateFolders = ["repos", "scratch"];

/** A Git process's status and output; `problem` says in a few words what went wrong, when it did. */
const git = (dir: string, args: Array<string>) => runGit(args, dir).pipe(
  Effect.map(({ status, stdout, stderr }) => ({ status, stdout, problem: stderr.trim().split("\n")[0] || `git exited ${status}` })),
  Effect.catchTag("OfficeError", (error) => Effect.succeed({ status: undefined, stdout: "", problem: error.message })),
);

/**
 * A problem for each of `separateFolders` the office's repository doesn't keep out: one its Git
 * rules don't ignore (`git check-ignore`), one holding files the repository already tracks, which
 * an ignore rule doesn't untrack, and one Git can't be asked about; none outside a Git repository.
 * The rules and the index are the owner's, so this only reads and says.
 */
export const unignoredFolders = Effect.fn("layout.unignoredFolders")(function* (dir: string, selected: ReadonlySet<string>) {
  const fs = yield* FileSystem.FileSystem;

  if (!(yield* fs.exists(join(dir, ".git")).pipe(Effect.orElseSucceed(() => false)))) {
    return [];
  }

  const problems = yield* Effect.forEach(separateFolders, Effect.fnUntraced(function* (folder) {
    if (!selected.has(folder) && !(yield* fs.exists(join(dir, folder)))) {
      return [];
    }
    const ignored = yield* git(dir, ["check-ignore", "--quiet", "--no-index", "--", `${folder}/checkout/file`]);

    if (ignored.status === 1) {
      return [`${folder}/ is not ignored by the office's Git rules, so its checkouts could be committed into the office; add /${folder}/ to .gitignore`];
    }

    if (ignored.status !== 0) {
      return [`${folder}/: couldn't ask Git whether the office's rules ignore it (${ignored.problem}), so its checkouts may not be kept out of the office`];
    }
    const tracked = yield* git(dir, ["ls-files", "-z", "--", `${folder}/`]);

    if (tracked.status !== 0) {
      return [`${folder}/: couldn't ask Git which of its files the office tracks (${tracked.problem}), so its checkouts may not be kept out of the office`];
    }
    const files = tracked.stdout.split("\0").filter(Boolean);

    return files.length === 0 ? [] : [`${folder}/ holds ${files.length === 1 ? "a file" : `${files.length} files`} the office's repository tracks (${files[0]}${files.length > 1 ? ", …" : ""}), which its ignore rules don't untrack; untrack them with git rm -r --cached ${folder}/`];
  }), { concurrency: 1 });

  return problems.flat();
}, Effect.mapError(error => new OfficeError({ message: error.message })));
