// What an office's folders should hold: clones and separate checkouts.
import { join } from "node:path";

import { Effect, FileSystem, Stream } from "effect";
import { ChildProcess } from "effect/process";

import { type Office, type Repository } from "./office.ts";
import { pluginClones } from "./features/opencode/delivery.ts";

export type Clone = { name: string; url: string; ref?: string; kind: "reference" | "plugin"; dir: string };

/** Every reference and plugin clone office.yaml declares, with the folder it belongs in. */
export function clones(office: Office, references: readonly Repository[]): Clone[] {
  return [
    ...references.map((reference) => ({ ...reference, kind: "reference" as const, dir: join(office.dir, "references", reference.name) })),
    ...pluginClones(office),
  ];
}

/**
 * Root folders that hold checkouts and files of their own, which the office's repository must
 * never commit: working repositories and scratch work, whether or not a package manages them.
 */
export const separateFolders = ["repos", "scratch"];

/** A Git process's status and output; `problem` says in a few words what went wrong, when it did. */
const git = (dir: string, args: string[]) => Effect.scoped(Effect.gen(function* () {
  const child = yield* ChildProcess.make("git", args, { cwd: dir, detached: false, stdin: "ignore" });
  const [stdout, stderr, status] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode], { concurrency: "unbounded" });

  return { status: Number(status), stdout, problem: stderr.trim().split("\n")[0] || `git exited ${status}` };
})).pipe(Effect.catchTag("PlatformError", (error) => Effect.succeed({ status: undefined, stdout: "", problem: error.message })));

/**
 * A problem for each of `separateFolders` the office's repository doesn't keep out: one its Git
 * rules don't ignore (`git check-ignore`), one holding files the repository already tracks, which
 * an ignore rule doesn't untrack, and one Git can't be asked about; none outside a Git repository.
 * The rules and the index are the owner's, so this only reads and says.
 */
export const unignoredFolders = Effect.fn("layout.unignoredFolders")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;

  if (!(yield* fs.exists(join(dir, ".git")).pipe(Effect.orElseSucceed(() => false)))) return [];

  const problems = yield* Effect.forEach(separateFolders, Effect.fnUntraced(function* (folder) {
    const ignored = yield* git(dir, ["check-ignore", "--quiet", "--no-index", "--", `${folder}/checkout/file`]);

    if (ignored.status === 1) return [`${folder}/ is not ignored by the office's Git rules, so its checkouts could be committed into the office; add /${folder}/ to .gitignore`];

    if (ignored.status !== 0) return [`${folder}/: couldn't ask Git whether the office's rules ignore it (${ignored.problem}), so its checkouts may not be kept out of the office`];
    const tracked = yield* git(dir, ["ls-files", "-z", "--", `${folder}/`]);

    if (tracked.status !== 0) return [`${folder}/: couldn't ask Git which of its files the office tracks (${tracked.problem}), so its checkouts may not be kept out of the office`];
    const files = tracked.stdout.split("\0").filter(Boolean);

    return files.length === 0 ? [] : [`${folder}/ holds ${files.length === 1 ? "a file" : `${files.length} files`} the office's repository tracks (${files[0]}${files.length > 1 ? ", …" : ""}), which its ignore rules don't untrack; untrack them with git rm -r --cached ${folder}/`];
  }), { concurrency: 1 });

  return problems.flat();
});
