import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { Effect, FileSystem, Option, Result, Schema } from "effect";
import { editorLinks } from "./loader/installed/links.ts";
import { git, runGit } from "./git.ts";
import { officeFailure } from "./features/opencode/files.ts";
import { officeEntries } from "./features/opencode/ownership.ts";
import { atomicWrite } from "./lib/atomic-write.ts";
import { OfficeError } from "./office.ts";
import type { Office } from "./office.ts";
import { changeText, failure, isFailure } from "./lib/change.ts";
import { appliedSettingsPath } from "../sdk/applied-settings.ts";

// A package's code gives the path: its type is checked here, not trusted.
const isExcludable = Schema.is(Schema.String.check(Schema.makeFilter(path => {
  const normal = normalize(path);

  return path !== "" && !isAbsolute(path) && normal === path && normal !== ".." && !normal.startsWith(`..${sep}`) && !/[\n\r]/.test(path) && normal !== ".office" && !normal.startsWith(`.office${sep}`);
})));

/**
 * An office-relative path a package's sync function excludes from commits, checked: inside the
 * office, outside `.office/` (excluded whole already) and on one line.
 */
export function excludedPath(path: string): Result.Result<string, OfficeError> {
  if (!isExcludable(path)) {
    return Result.fail(new OfficeError({ message: `can't exclude ${JSON.stringify(path)}: it must be a normalized path inside the office and outside .office/` }));
  }

  return Result.succeed(path);
}

export const excludeStart = "# office sync: its plumbing, rewritten on each sync. Add your own lines outside this block.";
export const excludeEnd = "# end of office sync";

/**
 * The applied settings' folder, listed apart from `/.office/*` so it can be excluded on its own
 * before the first whole block is written: sync publishes the snapshot before packages' sync
 * functions, any of which can stop the rest.
 */
const runtimeLine = `/${dirname(appliedSettingsPath)}/`;

/** Whether anything is at `path`, following links, as existsSync answers: an error reading it reads as no. */
const exists = (path: string) => FileSystem.FileSystem.use(fs => fs.exists(path)).pipe(Effect.orElseSucceed(() => false));

// Decoded keeping a byte-order mark, as readFileSync's "utf8" did: the owner's lines stay byte for byte.
const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });

const unlocated = "could not locate the office repository's info/exclude; Office's plumbing is not excluded from commits";

/**
 * Keeps Office's plumbing out of commits without touching the owner's .gitignore: one block in the
 * repository's info/exclude naming every entry of `.office/` (packages, clones, staging and
 * generated state) but the `committed` folders packages declare, sorted, each written
 * `.office/<name>/`, which are committed, each Office plugin delivery, and each path packages' sync
 * functions `excluded`, with a leading slash and no trailing one so a link matches, and a path's
 * pattern characters escaped so it names that one path. Lines outside the block are the
 * owner's and stay, byte for byte, CRLF endings included. An office that isn't a Git repository's
 * root gets nothing.
 *
 * A file whose markers don't form exactly one block is left alone and reported: guessing where an
 * unterminated block ends could delete the owner's lines. The file is replaced whole by rename, from
 * a read made just before, so a reader (Git, or another sync) never sees it truncated. Two syncs
 * writing at once each keep every owner line they read, and the last rename wins; only an owner
 * edit made within that moment, between a sync's read and its rename, can be overwritten.
 */
export const excludePlumbing = Effect.fn("excludePlumbing")(function* (office: Office, committed: ReadonlyArray<string>, excluded: ReadonlyArray<string> = []) {
  const paths = [...new Set([...yield* officeEntries(office), ...excluded])].sort();
  const wanted = ["/.office/*", runtimeLine, ...[...committed].sort().map(folder => `!/${folder}`), `/${dirname(editorLinks)}/`, ...paths.map(literal)];

  return yield* editExcludeBlock(office, () => wanted);
}, officeFailure);

/** An office-relative path as an exclude line naming that one path: leading slash, pattern characters escaped. */
function literal(path: string) {
  return `/${path.replaceAll(/[\\*?[]/g, String.raw`\$&`).replace(/ $/, String.raw`\ `)}`;
}

/**
 * Excludes the applied settings' folder at once, every other line kept, so a first sync that
 * publishes them and then stops doesn't leave them to be committed. A sync that completes writes
 * the same line in its whole block. Fails, for the caller not to publish, when Git still wouldn't
 * ignore them.
 */
export const excludeAppliedSettings = Effect.fn("excludeAppliedSettings")(function* (office: Office) {
  // Unlike the whole block's, an unlocated exclude file fails here: the caller must not publish.
  const changes = (yield* editExcludeBlock(office, block => (block.includes(runtimeLine) ? [...block] : [...block, runtimeLine]))).map(change => (change === unlocated ? failure(`FAILED ${unlocated}`) : change));

  if (changes.some(isFailure)) {
    return changes;
  }
  const problem = yield* committable(office, appliedSettingsPath);

  return problem === undefined ? changes : [...changes, failure(`FAILED ${problem}`)];
}, officeFailure);

/**
 * Why Git would commit the path, asked of Git with the office's real index, or nothing
 * when it ignores them. An owner's rule can re-include what the block excludes, and an office
 * inside another repository's worktree has no block of its own; an office in no worktree has
 * nothing to commit. When Git can't say whether the office is in a worktree (missing, or failing),
 * a `.git` in its folder or one above means it may be.
 */
const committable = Effect.fnUntraced(function* (office: Office, path: string) {
  // A git that doesn't start has no status, and the reason in place of its standard error.
  const ask = (...args: Array<string>) => runGit(args, office.dir).pipe(Effect.catch(error => Effect.succeed({ status: -1, stdout: "", stderr: error.message })));
  const unasked = (result: { stderr: string }) => `couldn't ask Git whether it ignores ${path}: ${result.stderr.trim()}`;

  if (!(yield* exists(join(office.dir, ".git")))) {
    const inside = yield* ask("rev-parse", "--is-inside-work-tree");

    if (inside.status !== 0) {
      const marker = yield* gitMarkerAbove(office.dir);

      return marker === undefined ? undefined : `${unasked(inside)}; ${marker} may make the office part of a Git worktree, so it could be committed. Make Git work there and sync again`;
    }
  }

  const tracked = yield* ask("--literal-pathspecs", "ls-files", "-z", "--cached", "--", path.replace(/\/$/, ""));

  if (tracked.status !== 0) {
    return unasked(tracked);
  }

  if (tracked.stdout !== "") {
    return `${path} is tracked in Git's index, so its changes would be committed; take it out of the index (git rm --cached ${path}) and sync again`;
  }
  const ignored = yield* ask("check-ignore", "-q", "--", path);

  if (ignored.status === 0) {
    return undefined;
  }

  if (ignored.status !== 1) {
    return unasked(ignored);
  }

  // Verbose also names a negating rule and exits 0 for it, so it only explains. The rule that
  // re-includes the file can be one on a folder above it, which Git names only for that folder.
  for (let parent = path; parent !== "."; parent = dirname(parent)) {
    const [rule = ""] = (yield* ask("check-ignore", "-v", "-n", "--", parent)).stdout.split("\t");

    if (rule !== "" && rule !== "::") {
      return `Git doesn't ignore ${path}: ${rule} re-includes ${parent}, so it would be committed; make Git ignore it and sync again`;
    }
  }

  return `Git doesn't ignore ${path}, so it would be committed; make Git ignore it and sync again`;
});

/**
 * The nearest `.git`, a repository folder or a linked worktree's file, in the folder or one above,
 * found without Git. Walks the real folders, as Git does from its working folder.
 */
export const gitMarkerAbove = Effect.fn("gitMarkerAbove")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  let at = yield* fs.realPath(dir);

  while (true) {
    const marker = yield* fs.stat(join(at, ".git")).pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)));

    if (marker?.type === "Directory" || marker?.type === "File") {
      return join(at, ".git");
    }

    if (dirname(at) === at) {
      return undefined;
    }
    at = dirname(at);
  }
}, officeFailure);

/**
 * Changes only the given paths' lines in the exclude block, at once: each of `remove` stops being
 * excluded and each of `add` is excluded, every other line of the block and the file kept. For a
 * package that placed or gave up paths outside a whole sync, which rewrites the block from every
 * package's paths: its command, or its sync that is about to stop the rest.
 */
export const updateExcluded = Effect.fn("updateExcluded")(function* (office: Office, change: { add?: ReadonlyArray<string>; remove?: ReadonlyArray<string> }) {
  const changes = yield* exclusionChanges(office, change);
  const failed = changes.flatMap(each => (isFailure(each) ? [each.failure.replace(/^FAILED /, "")] : each === unlocated ? [unlocated] : []));

  if (failed.length) {
    return yield* new OfficeError({ message: failed.join("; ") });
  }

  for (const path of change.add ?? []) {
    const problem = yield* committable(office, path);

    if (problem !== undefined) {
      return yield* new OfficeError({ message: problem });
    }
  }

  return changes.map(changeText);
}, officeFailure);

const exactExclusion = (path: string) => Effect.fromResult(excludedPath(path.replace(/\/$/, ""))).pipe(Effect.map(literal));

const exclusionChanges = Effect.fnUntraced(function* (office: Office, { add = [], remove = [] }: { add?: ReadonlyArray<string>; remove?: ReadonlyArray<string> }) {
  const adding = yield* Effect.forEach(add, exactExclusion);
  const removing = new Set(yield* Effect.forEach(remove, exactExclusion));

  return yield* editExcludeBlock(office, block => {
    const kept = block.filter(line => !removing.has(line) || adding.includes(line));

    return [...kept, ...adding.filter(line => !kept.includes(line))];
  });
});

// A `!` line takes a path back out of the exclusions, so adding one stops excluding the path.
const describeExclusion = (line: string, adding: boolean) => `${adding !== line.startsWith("!") ? "excluded" : "stopped excluding"} ${line.replace(/^!/, "")} from commits (info/exclude)`;

/**
 * Replaces the lines of Office's block in info/exclude with what `next` makes of them (none when
 * there is no block yet), and returns one line per exclusion added or removed.
 */
const editExcludeBlock = Effect.fnUntraced(function* (office: Office, next: (block: ReadonlyArray<string>) => Array<string>) {
  const fs = yield* FileSystem.FileSystem;

  if (!(yield* exists(join(office.dir, ".git")))) {
    return [];
  }

  // In a worktree office .git is a file; Git names the exclude file the worktrees share.
  const located = yield* git(["rev-parse", "--git-path", "info/exclude"], office.dir).pipe(Effect.option);

  if (Option.isNone(located)) {
    return [unlocated];
  }
  let exclude = resolve(office.dir, located.value);

  if (yield* exists(exclude)) {
    exclude = yield* fs.realPath(exclude);
  }
  const text = (yield* exists(exclude)) ? utf8.decode(yield* fs.readFile(exclude)) : "";
  const raw = text === "" ? [] : text.replace(/\n$/, "").split("\n");
  const lines = raw.map((line) => line.replace(/\r$/, ""));
  const starts = lines.flatMap((line, index) => (line === excludeStart ? [index] : []));
  const ends = lines.flatMap((line, index) => (line === excludeEnd ? [index] : []));

  if (starts.length > 1 || ends.length !== starts.length || (starts.length === 1 && ends[0] < starts[0])) {
    const at = relative(office.dir, exclude).startsWith("..") ? exclude : relative(office.dir, exclude);

    return [failure(`FAILED ${at} has ${starts.length} "${excludeStart}" and ${ends.length} "${excludeEnd}" lines, not one block; left unchanged, so Office's plumbing may not be excluded from commits. Delete the stray marker lines (or the whole block, which office sync writes again), keeping your own lines, then sync again`)];
  }

  // The block stays where it is; a file without one gets it at the end.
  const [start, end] = starts.length === 1 ? [starts[0], ends[0]] : [raw.length, raw.length - 1];
  const block = lines.slice(start + 1, end);
  const wanted = next(block);

  if (starts.length === 0 && wanted.length === 0) {
    return [];
  }
  const [before, after] = [raw.slice(0, start), raw.slice(end + 1)];
  // Office's lines take the file's line ending: CRLF when all of its lines have one.
  const cr = text.includes("\r\n") && !/(^|[^\r])\n/.test(text) ? "\r" : "";
  const updated = `${[...before, ...[excludeStart, ...wanted, excludeEnd].map((line) => line + cr), ...after].join("\n")}\n`;

  if (updated === text) {
    return [];
  }

  yield* atomicWrite(exclude, updated, 0o644);

  const added = wanted.filter((line) => !block.includes(line));
  const removed = block.filter((line) => !wanted.includes(line));

  return [
    ...added.map((line) => describeExclusion(line, true)),
    ...removed.map((line) => describeExclusion(line, false)),
  ];
});
