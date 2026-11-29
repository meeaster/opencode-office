// The git operations sync needs: shallow clones of a ref, kept current by fetching that ref, and
// copies of one folder of a repository.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, type BigIntStats } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";

import { Effect, FileSystem, Option, Schema, Stream } from "effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { isPlatformError } from "effect/PlatformError";
import { ChildProcess } from "effect/process";

import type { ReferenceGit } from "../packages/references/tasks/refresh.ts";
import { type RenameError, renameNoReplace } from "./lib/no-replace.ts";
import { plain, plainPromise } from "./lib/plain.ts";
import { OfficeError } from "./office.ts";
import { streamChecked } from "./report/index.ts";
import { decode } from "./parse.ts";

function gitOutput(args: string[], cwd?: string, checkoutFd?: number): string {
  // Explicit POSIX stdio mapping: child fd 3 duplicates the ALREADY locked
  // description. Even SIGKILL of this process cannot drop Git's duplicate.
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: checkoutFd === undefined ? ["ignore", "pipe", "pipe"] : ["ignore", "pipe", "pipe", checkoutFd] });
}

export function git(args: string[], cwd?: string): string {
  return gitOutput(args, cwd).trim();
}

function head(dir: string): string {
  return git(["rev-parse", "HEAD"], dir);
}

/**
 * Runs git to its end in `cwd`, its stdin closed and not detached: its trimmed standard output, or
 * a failure quoting its standard error, as execFileSync's did. `env` is set over this process's.
 */
const gitRun = Effect.fnUntraced(function* (args: readonly string[], cwd?: string, env?: Record<string, string>) {
  const ran = yield* Effect.scoped(Effect.gen(function* () {
    const child = yield* ChildProcess.make("git", args, { cwd, env, extendEnv: true, detached: false, stdin: "ignore" });
    const [stdout, stderr, status] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode], { concurrency: "unbounded" });

    return { status: Number(status), stdout, stderr };
  })).pipe(Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));

  if (ran.status !== 0) return yield* new OfficeError({ message: `Command failed: git ${args.join(" ")}\n${ran.stderr}` });

  return ran.stdout.trim();
});

const headOf = (dir: string) => gitRun(["rev-parse", "HEAD"], dir);

/** Compare the configured fetch origin before even cleaning up an unborn reference clone.
 * Git resolves a relative file remote from the checkout, independent of the CLI's cwd. */
export function referenceOriginProblem(dir: string, wanted: string): string | undefined {
  if ([dir, dirname(dir)].some(path => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())) return `${dir} is reached through a link; refusing to update it`;

  if (!existsSync(join(dir, ".git"))) return undefined;
  let actual;

  try {
    const urls = gitOutput(["config", "--null", "--get-all", "remote.origin.url"], dir).split("\0").slice(0, -1);

    if (urls.length !== 1) return `expected one origin ${wanted}, found ${urls.join(", ")}; checkout left unchanged`;
    [actual] = urls;
  } catch {
    return `expected origin ${wanted}, but ${dir} has no readable origin; checkout left unchanged`;
  }

  if (actual === wanted) return;

  // Git may store an absolute local origin for a relative clone argument. Require the
  // same existing path; lexical normalization alone doesn't establish that through links.
  if (![actual, wanted].some(url => /^[^/]+:/.test(url))) {
    const local = (url: string) => realpathSync.native(isAbsolute(url) ? url : `${dir}/${url}`);

    try {
      if (local(actual) === local(wanted)) return;
    } catch {
      // An unavailable path cannot establish equivalence.
    }
  }

  return `expected origin ${wanted}, found ${actual}; checkout left unchanged`;
}

// Stored with the checkout, only after a successful fetch and checkout. A package-only
// sync can publish a new desired ref without ever applying it to an existing clone.
const appliedReference = "office.appliedReference";
const AppliedPair = Schema.Struct({ origin: Schema.String, ref: Schema.String, commit: Schema.String });

function recordReference(dir: string, origin: string, ref: string, commit: string, checkoutFd?: number): void {
  if (head(dir) !== commit) throw new Error(`reference ${dir}: HEAD is not the fetched commit ${commit}; not recording success`);
  gitOutput(["config", "--local", "--replace-all", appliedReference, JSON.stringify({ origin, ref, commit })], dir, checkoutFd);
}

/** Only a recorded origin, ref and commit matching HEAD proves what this worktree applied. */
export const appliedReferenceProblem = Effect.fn("git.appliedReferenceProblem")(function* (dir: string, origin: string, ref = "HEAD") {
  const missing = `desired ${origin} @ ${ref}, no unambiguous applied origin and ref with a verified commit; run a healthy reference sync`;
  const recorded = yield* gitRun(["config", "--local", "--get-all", appliedReference], dir).pipe(Effect.option);

  if (Option.isNone(recorded)) return missing;
  const read = decode(Schema.fromJsonString(AppliedPair), recorded.value);

  if (!read.ok) return missing;
  const pair = read.value;

  if (pair.origin !== origin || pair.ref !== ref) return `desired ${origin} @ ${ref}, last applied ${pair.origin} @ ${pair.ref}; run a healthy reference sync`;
  const actual = yield* headOf(dir).pipe(Effect.option);

  if (Option.isNone(actual)) return missing;

  if (actual.value !== pair.commit) return `expected applied commit ${pair.commit}, found HEAD ${actual.value}; run a healthy reference sync`;
});

/**
 * Whether `dir` is a clone of its own, with its own `.git`, which sync fetches into; false when
 * nothing, or an empty folder, is there to clone into. Anything else throws, naming what is
 * there: git run in it would act on whatever repository contains it, such as the office.
 */
export function isClone(dir: string): boolean {
  if (existsSync(join(dir, ".git"))) return true;

  let entry;

  try {
    entry = lstatSync(dir);
  } catch {
    // Nothing there.
    return false;
  }

  const found = entry.isSymbolicLink() ? `a link to ${readlinkSync(dir)}` : !entry.isDirectory() ? "a file" : readdirSync(dir).length > 0 ? "a folder that isn't a repository of its own (no .git)" : undefined;

  if (found === undefined) return false;

  throw new Error(`${dir} holds ${found}, not a clone; move it away so office sync can clone there`);
}

/**
 * Whether `dir` holds only a `.git` whose HEAD names no commit: what a shallow clone that failed
 * left before clones cleaned up after themselves. Nothing is lost by removing it.
 */
function unbornClone(dir: string): boolean {
  if (!existsSync(join(dir, ".git")) || readdirSync(dir).some((name) => name !== ".git")) return false;

  try {
    git(["rev-parse", "--verify", "--quiet", "HEAD"], dir);

    return false;
  } catch {
    return true;
  }
}

/**
 * Clones `url` at `ref` (a branch, tag or commit; the default branch when undefined) into `dir`,
 * shallowly. Returns "cloned"; a failed clone leaves nothing behind.
 */
export function cloneShallow(url: string, ref: string | undefined, dir: string): "cloned" {
  const existed = existsSync(dir);

  mkdirSync(dirname(dir), { recursive: true });

  try {
    git(["init", "--quiet", dir]);
    git(["remote", "add", "origin", url], dir);
    git(["fetch", "--quiet", "--depth", "1", "origin", ref ?? "HEAD"], dir);
    git(["checkout", "--quiet", "--detach", "FETCH_HEAD"], dir);
  } catch (error) {
    rmSync(existed ? join(dir, ".git") : dir, { recursive: true, force: true });

    throw error;
  }

  return "cloned";
}

const licenseNames = ["LICENSE", "LICENSE.md", "LICENSE.txt", "COPYING"];

/**
 * Copies the folder `path` of `repo` at `ref` into `to`, with the repository's licence when the
 * folder has none of its own, and returns the commit copied. `ref` is a branch, a tag or a full
 * commit SHA: git fetches nothing by an abbreviated SHA.
 */
export function copyFromRepository({ repo, ref, path }: { repo: string; ref?: string; path: string }, to: string): string {
  return withCheckout(repo, ref, (checkout) => {
    copyFolder(checkout, path, to);

    return head(checkout);
  });
}

/**
 * Runs `use` on a shallow checkout of `repo` at `ref` in a temporary folder, removed afterwards.
 * A failed fetch of what looks like an abbreviated SHA says so.
 */
function withCheckout<Result>(repo: string, ref: string | undefined, use: (checkout: string) => Result): Result {
  const checkout = mkdtempSync(join(tmpdir(), "office-copy-"));

  try {
    try {
      cloneShallow(repo, ref, checkout);
    } catch (error) {
      const hint = ref !== undefined && /^[0-9a-f]{4,39}$/.test(ref) ? ` (${ref} looks like an abbreviated commit; use the full 40-character SHA)` : "";

      throw new Error(`${error instanceof Error ? error.message.trim() : String(error)}${hint}`, { cause: error });
    }

    return use(checkout);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
}

/** Copies the folder `path` of a checkout into `to`, with the repository's licence when the folder has none of its own. */
function copyFolder(checkout: string, path: string, to: string): void {
  cpSync(join(checkout, path), to, { recursive: true });

  const license = licenseNames.find((name) => existsSync(join(checkout, name)));

  if (license !== undefined && !licenseNames.some((name) => existsSync(join(to, name)))) cpSync(join(checkout, license), join(to, license));
}

// The same operations without blocking, for sync, which runs several at once while a spinner
// shows them. Each line git prints goes to `line`; on failure the error carries git's stderr, as
// execFileSync's does. `verbose` asks git for its progress meter, which it prints only on request
// when its output isn't a terminal; otherwise git stays quiet and prints only what went wrong.
type GitOptions = { line?: (text: string) => void; verbose?: boolean };

/** `checkoutFd`, a checkout's held lease, is inherited by Git, as `gitOutput` does. */
async function gitStreamed(args: string[], cwd: string | undefined, { line = () => {}, verbose = false }: GitOptions, checkoutFd?: number): Promise<void> {
  const [command, ...rest] = args;
  const flags = verbose && (command === "fetch" || command === "clone") ? ["--progress"] : command === "fetch" || command === "clone" ? ["--quiet"] : [];

  await streamChecked("git", [command, ...flags, ...rest], { cwd, line, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, fd: checkoutFd });
}

async function fetchNewShallow(url: string, ref: string | undefined, dir: string, options: GitOptions) {
  git(["init", "--quiet", dir]);
  git(["remote", "add", "origin", url], dir);
  await gitStreamed(["fetch", "--depth", "1", "origin", ref ?? "HEAD"], dir, options);
}

/** The device and inode of what is at `path` (undefined: nothing), as bigints: FileSystem's numbers could round a 64-bit inode. */
const identity = (path: string) => Effect.try({
  try: () => lstatSync(path, { bigint: true, throwIfNoEntry: false }),
  catch: error => new OfficeError({ message: error instanceof Error ? error.message : String(error) }),
});

const sameEntry = (path: string, original: BigIntStats) => identity(path).pipe(Effect.map(entry => entry?.dev === original.dev && entry.ino === original.ino));

/** Removes `path`, a folder, only while it is empty: FileSystem.remove has no rmdir. */
const removeEmpty = (path: string) => Effect.try({
  try: () => rmdirSync(path),
  catch: error => new OfficeError({ message: error instanceof Error ? error.message : String(error) }),
});

// A file in the claim's .git holding a random token. A freed inode number is reused by the next
// entry created (ext4 does so at once), so an owner who deletes the claim and recreates the
// destination can match its device and inode. Only Office's own .git holds the token.
const claimToken = "office-claim";

/** A plugin refusal whose message is safe to show: it never quotes Git output or URLs. */
export class PluginCheckoutProblem extends Schema.TaggedError<PluginCheckoutProblem>()("PluginCheckoutProblem", { message: Schema.String }) {}

export const existingPluginDestination = "existing folder at the plugin destination kept; office sync clones only into a path that does not exist. Move it aside, then sync again";

/** The commit a checkout's HEAD names, read without fetching missing promisor objects; undefined
 * when it names none (an unborn or broken checkout). Changes nothing in the checkout. */
export const verifiedHead = Effect.fn("git.verifiedHead")(function* (dir: string) {
  return yield* gitRun(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], dir, { GIT_NO_LAZY_FETCH: "1" }).pipe(
    Effect.map(commit => commit || undefined),
    Effect.orElseSucceed(() => undefined),
  );
});

/**
 * Whether `dir` is provably a checkout of its own whose fetch URL is `url`: its `.git` a real
 * folder, the top of its own work tree, with one origin that Git's effective URL agrees with.
 * Nothing it reads is quoted, since raw Git URLs can hold credentials.
 */
export const pluginCheckoutVerified = Effect.fn("git.pluginCheckoutVerified")(function* (dir: string, url: string) {
  const fs = yield* FileSystem.FileSystem;
  const metadata = join(dir, ".git");

  return yield* Effect.gen(function* () {
    if ((yield* fs.lstat(metadata)).type !== "Directory" || (yield* plain(() => referenceOriginProblem(dir, url)))) return false;

    return (yield* fs.realPath(yield* gitRun(["rev-parse", "--show-toplevel"], dir))) === (yield* fs.realPath(dir)) &&
      (yield* fs.realPath(yield* gitRun(["rev-parse", "--absolute-git-dir"], dir))) === (yield* fs.realPath(metadata)) &&
      (yield* gitRun(["remote", "get-url", "--all", "origin"], dir)) === (yield* gitRun(["config", "--local", "--get", "remote.origin.url"], dir));
  }).pipe(
    // referenceOriginProblem is plain and throws Node's errors, which plain() keeps as defects.
    Effect.catchDefect(() => Effect.succeed(false)),
    Effect.orElseSucceed(() => false),
  );
});

/** A no-replace rename: `renameNoReplace`, or a test's wrapper around it. */
export type NoReplaceRename = (from: string, to: string) => Effect.Effect<void, RenameError>;

/** Office's rename into place: atomic, and never over an entry someone else put there. */
const publish = (rename: NoReplaceRename, from: string, to: string) => rename(from, to).pipe(Effect.mapError(({ code }) => new PluginCheckoutProblem({
  message: code === "EEXIST" ? existingPluginDestination : `cannot place the plugin without risking replacing an entry (${code}); nothing was published`,
})));

/**
 * First delivery of a plugin clone to `dir`, which must not exist. Git initializes the claim, a
 * folder with `.git` and the declared origin, in a private staging folder made in `stagingParent`,
 * which must share `dir`'s filesystem; the claim is renamed
 * into place without replacement, so an owner's folder (even an empty one) is never adopted or
 * written to. Git fetches with the final gitdir, so path-specific Git config applies, then checks
 * out into the staging folder. Publication withdraws the claim and renames the complete tree into
 * place, again without replacement: OpenCode sees at most the claim with its `.git`, then the
 * whole checkout. Anything that replaces or enters the claim meanwhile stays where its author put
 * it, with the same inode and metadata. `rename` is the no-replace rename, replaceable in tests.
 */
export function clonePluginStreamed<E, R>(
  url: string, ref: string | undefined, dir: string, stagingParent: string, verifyCheckout: () => Effect.Effect<void, E, R>, rename: NoReplaceRename = renameNoReplace,
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;

    yield* fs.makeDirectory(dirname(dir), { recursive: true });
    const work = yield* fs.makeTempDirectory({ directory: stagingParent, prefix: "plugin-" });
    // Office's own folders, which never receive a withdrawn entry; only these are removed whole.
    const claim = join(work, "claim");
    const tree = join(work, "tree");
    // Holding paths for entries withdrawn from the destination. An entry is removed from one only
    // after it is shown to be Office's; anything else goes back or stays there.
    const heldGit = join(work, "git");
    const released = join(work, "released");
    const metadata = join(dir, ".git");
    const token = yield* SecureRandom.SecureRandom.use(random => random.uuidV4()).pipe(Effect.provide(SecureRandom.layerWebCrypto));
    const kept: string[] = [];
    let published = false;
    let holdingClaim = false;

    // Git writes the claim's .git while it is still in staging: never into an owner's folder.
    const [folder, owned] = yield* Effect.gen(function* () {
      yield* gitRun(["init", "--quiet", claim]);
      yield* gitRun(["remote", "add", "origin", url], claim);
      yield* fs.writeFileString(join(claim, ".git", claimToken), token, { flag: "wx" });

      return [yield* identity(claim), yield* identity(join(claim, ".git"))];
    }).pipe(Effect.onError(() => fs.remove(work, { recursive: true, force: true }).pipe(Effect.ignore)));

    if (folder === undefined || owned === undefined) return yield* Effect.die(new Error(`the plugin claim at ${claim} vanished as it was made`));

    /** Whether `path` is Office's .git: the same inode, still holding the token. */
    const ownGit = (path: string) => Effect.gen(function* () {
      return (yield* sameEntry(path, owned)) && (yield* fs.lstat(join(path, claimToken))).type === "File" && (yield* fs.readFileString(join(path, claimToken))) === token;
    });

    /** Whether `path` is the claim: the same folder, holding nothing but Office's .git. */
    const ownClaim = (path: string) => Effect.gen(function* () {
      return (yield* sameEntry(path, folder)) && (yield* fs.readDirectory(path)).join("/") === ".git" && (yield* ownGit(join(path, ".git")));
    });

    const verify = Effect.gen(function* () {
      yield* verifyCheckout();

      // Missing or unreadable: changed.
      const same = yield* Effect.gen(function* () {
        return (yield* sameEntry(dir, folder)) && (yield* ownGit(metadata));
      }).pipe(Effect.orElseSucceed(() => false));

      if (!same) return yield* new PluginCheckoutProblem({ message: "plugin destination changed during delivery; nothing was published" });
    });

    /**
     * Moves `path` into `holding` and keeps it there only while `ours` says so. Anything else, which
     * someone substituted, goes straight back without replacing anything; if it cannot, it stays in
     * `holding`, which is then never removed, less Office's own .git if it is in there. Succeeds with
     * whether `path` was ours; a missing path, or one whose parent is no longer a folder, was not.
     */
    const withdraw = (path: string, ours: (held: string) => Effect.Effect<boolean, unknown>, holding: string) => Effect.gen(function* () {
      const moved = yield* rename(path, holding).pipe(Effect.as(true), Effect.catchIf(({ code }) => code === "ENOENT" || code === "ENOTDIR", () => Effect.succeed(false)));

      if (!moved) return false;

      // An entry that cannot be checked, such as a file, is not ours.
      if (yield* ours(holding).pipe(Effect.orElseSucceed(() => false))) return true;

      yield* rename(holding, path).pipe(Effect.catch(() => Effect.gen(function* () {
        const where = `an entry that appeared at ${path} during delivery is kept at ${holding}`;

        kept.push(where);

        // Not Office's .git, or not a folder: left as it is.
        if (yield* ownGit(join(holding, ".git")).pipe(Effect.orElseSucceed(() => false))) yield* fs.remove(join(holding, ".git"), { recursive: true }).pipe(Effect.ignore);

        return yield* new PluginCheckoutProblem({ message: where });
      })));

      return false;
    });

    /** Takes back Office's claim, or else just its `.git`, if still at the destination. */
    const withdrawClaim = Effect.gen(function* () {
      if (yield* withdraw(dir, ownClaim, released)) return yield* fs.remove(released, { recursive: true });

      if (yield* withdraw(metadata, ownGit, heldGit)) yield* fs.remove(heldGit, { recursive: true });
    });

    const deliver = Effect.gen(function* () {
      yield* publish(rename, claim, dir);
      published = true;
      yield* verify;
      yield* plainPromise(() => gitStreamed(["fetch", "--depth", "1", "origin", ref ?? "HEAD"], dir, {}));
      yield* verify;
      yield* fs.makeDirectory(tree);
      yield* gitRun(["--work-tree", tree, "checkout", "--quiet", "--detach", "FETCH_HEAD"], dir);
      yield* verify;

      // One withdrawal of the whole claim, so nothing can be swapped in between two of them.
      if (!(yield* withdraw(dir, ownClaim, released))) return yield* new PluginCheckoutProblem({ message: "plugin destination changed during delivery; kept what appeared there and published nothing" });
      holdingClaim = true;
      yield* fs.remove(join(released, ".git", claimToken));
      yield* fs.rename(join(released, ".git"), join(tree, ".git"));
      yield* removeEmpty(released);
      holdingClaim = false;
      yield* publish(rename, tree, dir);

      return "cloned" as const;
    });

    const cleanup = Effect.gen(function* () {
      yield* fs.remove(tree, { recursive: true, force: true });
      yield* fs.remove(claim, { recursive: true, force: true });

      // Office's claim, withdrawn and verified, if publication stopped before taking its .git.
      if (holdingClaim) yield* fs.remove(released, { recursive: true, force: true });

      // Fails, keeping the staging folder, only while a kept entry is in it.
      yield* removeEmpty(work).pipe(Effect.ignore);
    }).pipe(Effect.orDie);

    return yield* deliver.pipe(
      Effect.catchCause(cause => Effect.gen(function* () {
        // The original failure is the one to report; a kept entry is added below.
        if (published) yield* withdrawClaim.pipe(Effect.ignoreCause);

        // An entry that could not be put back outranks the original failure: it says where it is.
        if (kept.length > 0) return yield* new PluginCheckoutProblem({ message: `${kept.join("; ")}; move it back yourself` });

        return yield* Effect.failCause(cause);
      })),
      Effect.ensuring(cleanup),
    );
    // A catchTag would lose `E`'s type.
  }).pipe(Effect.catchIf(isPlatformError, error => Effect.fail(new OfficeError({ message: error.message }))));
}

/** Updates a verified plugin checkout to the newest commit of `ref`, streaming progress. */
export function refreshCloneStreamed<E, R>(ref: string | undefined, dir: string, options: GitOptions, verifyCheckout: () => Effect.Effect<void, E, R>) {
  return Effect.gen(function* () {
    const before = yield* verifiedHead(dir);

    if (!before) return yield* new PluginCheckoutProblem({ message: "plugin checkout has no commit; left unchanged" });
    yield* plainPromise(() => gitStreamed(["fetch", "--depth", "1", "origin", ref ?? "HEAD"], dir, options));
    yield* verifyCheckout(); // The fetch may have waited while another process redirected the checkout.
    yield* gitRun(["checkout", "--quiet", "--force", "--detach", "FETCH_HEAD"], dir);

    return (yield* headOf(dir)) === before ? "current" as const : "updated" as const;
  });
}

/**
 * A reference checkout's Git operations. The caller holds the checkout's lease for the whole
 * operation, fetch included; `fd` is that lease, which each Git command changing the existing
 * checkout inherits, its fetch and the removal of the fetched ref included.
 */
export function referenceGit({ dir, url, ref = "HEAD" }: { dir: string; url: string; ref?: string }, fd: number): ReferenceGit {
  function targetProblem(present: boolean) {
    const problem = referenceOriginProblem(dir, url);

    if (problem) return problem;

    if (isClone(dir) !== present) return `reference checkout ${present ? "disappeared" : "already exists"}; retry sync`;
  }

  const stageClone: ReferenceGit["stageClone"] = async (options, verify) => {
    mkdirSync(dirname(dir), { recursive: true });
    const staging = mkdtempSync(join(dirname(dir), `.office-${basename(dir)}-`));
    let moved = false;

    try {
      await fetchNewShallow(url, ref, staging, options);
      git(["checkout", "--quiet", "--detach", "FETCH_HEAD"], staging);
      recordReference(staging, url, ref, head(staging));
      verify();
      renameSync(staging, dir);
      moved = true;

      return "cloned";
    } finally {
      if (!moved) rmSync(staging, { recursive: true, force: true });
    }
  };

  const fetchExisting: ReferenceGit["fetchExisting"] = async (options, verify) => {
    const pending = `refs/office-fetch/${randomUUID()}`;

    try {
      await gitStreamed(["fetch", "--depth", "1", "--no-write-fetch-head", "--no-tags", "--refmap=", "--", "origin", `${ref}:${pending}`], dir, options, fd);
      verify();
      const commit = git(["rev-parse", "--verify", `${pending}^{commit}`], dir);
      const before = unbornClone(dir) ? undefined : head(dir);
      // A failed/interrupted local checkout cannot leave a previous success as authority.
      gitOutput(["config", "--local", "--replace-all", appliedReference, "null"], dir, fd);
      gitOutput(["checkout", "--quiet", "--force", "--detach", commit], dir, fd);
      recordReference(dir, url, ref, commit, fd);

      return before === commit ? "current" : "updated";
    } finally {
      if (existsSync(join(dir, ".git"))) gitOutput(["update-ref", "-d", pending], dir, fd);
    }
  };

  return { targetProblem, stageClone, fetchExisting };
}
