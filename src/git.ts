// The git operations sync needs: plugin clones of a ref, kept current by fetching that ref, and
// copies of one folder of a repository.
import { lstatSync, rmdirSync } from "node:fs";
import type { BigIntStats } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

import { Effect, FileSystem, Option, Schema, Stream } from "effect";
import type { Duration } from "effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { isPlatformError } from "effect/PlatformError";
import type { PlatformError } from "effect/PlatformError";
import { ChildProcess } from "effect/process";
import type { ChildProcessSpawner } from "effect/process";

import { renameNoReplace } from "./lib/no-replace.ts";
import type { RenameError } from "./lib/no-replace.ts";
import { signalDeath } from "./lib/trace.ts";
import { OfficeError } from "./office.ts";
import { streamChecked } from "./report/index.ts";

const failed = (args: ReadonlyArray<string>, stderr: string) => new OfficeError({ message: `Command failed: git ${args.join(" ")}\n${stderr}` });

// Every git office runs leads a process group of its own (a session, so no terminal), and
// stopping it signals the group: that reaches its transport helper (git-remote-https, ssh, a
// credential helper) and the helper's own command, which git leaves running when it is
// signalled. A process that ignores SIGTERM is killed after `forceKillAfter`. Git that can't
// reach a terminal can't prompt either, so it is told not to try.
const forceKillAfter: Duration.Input = "2 seconds";
const promptless = { GIT_TERMINAL_PROMPT: "0" };

/**
 * A signal nothing else answers ends office at once, closing no scope; git, outside the
 * terminal's process group, would miss that Ctrl+C and outlive office. So while git starts or
 * runs, such a signal stops every running git's group, once none is still starting, then ends
 * office by the signal as before. Where a command answers the signal (`reported`, the reader's
 * full sync, the worker transport), it interrupts what runs git, and closing git's scope stops it.
 */
type Fallback = { users: number; starting: number; groups: Set<number>; signal?: NodeJS.Signals };

const fallback: Fallback = { users: 0, starting: 0, groups: new Set() };

const end = (signal: NodeJS.Signals) => {
  for (const group of fallback.groups) {
    try {
      process.kill(-group, "SIGTERM");
    } catch {
      // Already gone.
    }
  }

  stopListening();
  // Death by a signal fires no exit event and leaves no time for an Effect, so only spans written synchronously can be saved.
  signalDeath.endSpans();
  process.kill(process.pid, signal);
};

const listeners = new Map((["SIGINT", "SIGTERM", "SIGHUP"] as const).map(signal => [signal, () => {
  if (process.listenerCount(signal) > 1) {
    return;
  }
  fallback.signal ??= signal;

  if (fallback.starting === 0) {
    end(fallback.signal);
  }
}]));

const stopListening = () => {
  for (const [signal, listener] of listeners) {
    process.off(signal, listener);
  }
};

/** Runs `start`, which starts git, under the fallback, and counts git's group as running until the scope closes. */
const watched = <A, E, R>(start: Effect.Effect<A, E, R>, groupOf: (started: A) => number) => Effect.acquireRelease(
  Effect.sync(() => {
    if (fallback.users++ === 0) {
      for (const [signal, listener] of listeners) {
        process.on(signal, listener);
      }
    }
    fallback.starting++;
  }),
  () => Effect.sync(() => {
    if (--fallback.users === 0) {
      stopListening();
    }
  }),
).pipe(
  Effect.andThen(start.pipe(
    Effect.tap(started => Effect.sync(() => fallback.groups.add(groupOf(started)))),
    Effect.onExit(() => Effect.sync(() => {
      fallback.starting--;

      if (fallback.signal !== undefined && fallback.starting === 0) {
        end(fallback.signal);
      }
    })),
  )),
  Effect.tap(started => Effect.addFinalizer(() => Effect.sync(() => fallback.groups.delete(groupOf(started))))),
);

/** A started git: its output, and its exit status once it ends. */
type GitProcess = {
  stdout: Stream.Stream<Uint8Array, PlatformError>;
  stderr: Stream.Stream<Uint8Array, PlatformError>;
  exitCode: Effect.Effect<number, PlatformError>;
};

/** How git is started: in `cwd`, with `env` over this process's. */
type GitStart = { cwd?: string; env?: Record<string, string> };

/**
 * Starts git, its stdin closed, in a process group of its own, which the scope's end stops. The
 * one way office starts git.
 */
const startGit = (args: ReadonlyArray<string>, { cwd, env }: GitStart = {}) => watched(ChildProcess.make("git", args, { cwd, env: { ...promptless, ...env }, extendEnv: true, detached: true, forceKillAfter, stdin: "ignore" }), child => child.pid).pipe(
  Effect.map((child): GitProcess => ({ stdout: child.stdout, stderr: child.stderr, exitCode: Effect.map(child.exitCode, Number) })),
);

/** How git run to its end went: its exit status and what it printed. */
export type GitRan = { status: number; stdout: string; stderr: string };

/**
 * Runs git to its end in `cwd` and tells how it went, whatever its exit status; only a git that
 * doesn't start fails. `env` is set over this process's.
 */
export const runGit = Effect.fnUntraced(function* (args: ReadonlyArray<string>, cwd?: string, env?: Record<string, string>) {
  return yield* Effect.scoped(Effect.gen(function* () {
    const child = yield* startGit(args, { cwd, env });
    const [stdout, stderr, status] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode], { concurrency: "unbounded" });

    return { status, stdout, stderr } satisfies GitRan;
  })).pipe(Effect.catchIf(isPlatformError, error => Effect.fail(new OfficeError({ message: error.message }))));
});

/** `runGit`'s standard output, or a failure quoting its standard error when git exits other than 0. */
const gitOutput = Effect.fnUntraced(function* (args: ReadonlyArray<string>, cwd?: string, env?: Record<string, string>) {
  const ran = yield* runGit(args, cwd, env);

  if (ran.status !== 0) {
    return yield* failed(args, ran.stderr);
  }

  return ran.stdout;
});

/** Git's standard output, trimmed, or a failure quoting its standard error (`Command failed: git …`). */
export const git = (args: ReadonlyArray<string>, cwd?: string, env?: Record<string, string>) => gitOutput(args, cwd, env).pipe(Effect.map(output => output.trim()));

const headOf = (dir: string) => git(["rev-parse", "HEAD"], dir);

/** Whether `path` exists, as existsSync answers: an error reading it reads as no. */
const exists = (path: string) => FileSystem.FileSystem.use(fs => fs.exists(path)).pipe(Effect.orElseSucceed(() => false));

const uuid = SecureRandom.SecureRandom.use(random => random.uuidV4()).pipe(Effect.provide(SecureRandom.layerWebCrypto));

/** Why the checkout at `dir` doesn't fetch from `wanted`, its one configured origin; undefined when it does or has no `.git`.
 * Git resolves a relative file remote from the checkout, independent of the CLI's cwd. */
const originProblem = Effect.fn("git.originProblem")(function* (dir: string, wanted: string) {
  const fs = yield* FileSystem.FileSystem;
  const linked = (path: string) => fs.lstat(path).pipe(Effect.map(info => info.type === "SymbolicLink"), Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)));

  if ((yield* linked(dir)) || (yield* linked(dirname(dir)))) {
    return `${dir} is reached through a link; refusing to update it`;
  }

  if (!(yield* exists(join(dir, ".git")))) {
    return undefined;
  }
  const urls = yield* gitOutput(["config", "--null", "--get-all", "remote.origin.url"], dir).pipe(Effect.map(output => output.split("\0").slice(0, -1)), Effect.option);

  if (Option.isNone(urls)) {
    return `expected origin ${wanted}, but ${dir} has no readable origin; checkout left unchanged`;
  }

  const [actual] = urls.value;

  if (urls.value.length !== 1 || actual === undefined) {
    return `expected one origin ${wanted}, found ${urls.value.join(", ")}; checkout left unchanged`;
  }

  if (actual === wanted) {
    return undefined;
  }

  // Git may store an absolute local origin for a relative clone argument. Require the
  // same existing path; lexical normalization alone doesn't establish that through links.
  if (![actual, wanted].some(url => /^[^/]+:/.test(url))) {
    const local = (url: string) => fs.realPath(isAbsolute(url) ? url : `${dir}/${url}`);

    // An unavailable path cannot establish equivalence.
    if (yield* Effect.all([local(actual), local(wanted)]).pipe(Effect.map(([a, b]) => a === b), Effect.orElseSucceed(() => false))) {
      return undefined;
    }
  }

  return `expected origin ${wanted}, found ${actual}; checkout left unchanged`;
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));

/**
 * Whether `dir` is a clone of its own, with its own `.git`, which sync fetches into; false when
 * nothing, or an empty folder, is there to clone into. Anything else fails, naming what is
 * there: git run in it would act on whatever repository contains it, such as the office.
 */
export const isClone = Effect.fn("git.isClone")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;

  if (yield* exists(join(dir, ".git"))) {
    return true;
  }

  // Unreadable: nothing there.
  const entry = yield* fs.lstat(dir).pipe(Effect.option);

  if (Option.isNone(entry)) {
    return false;
  }

  const found = entry.value.type === "SymbolicLink" ? `a link to ${yield* fs.readLink(dir)}` : entry.value.type !== "Directory" ? "a file" : (yield* fs.readDirectory(dir)).length > 0 ? "a folder that isn't a repository of its own (no .git)" : undefined;

  if (found === undefined) {
    return false;
  }

  return yield* new OfficeError({ message: `${dir} holds ${found}, not a clone; move it away so office sync can clone there` });
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));

/**
 * Clones `url` at `ref` (a branch, tag or commit; the default branch when undefined) into `dir`,
 * shallowly. Succeeds with "cloned"; a failed clone leaves nothing behind.
 */
export const cloneShallow = Effect.fn("git.cloneShallow")(function* (url: string, ref: string | undefined, dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const existed = yield* exists(dir);

  yield* fs.makeDirectory(dirname(dir), { recursive: true });

  yield* Effect.gen(function* () {
    yield* git(["init", "--quiet", dir]);
    yield* git(["remote", "add", "origin", url], dir);
    yield* git(["fetch", "--quiet", "--depth", "1", "origin", ref ?? "HEAD"], dir);
    yield* git(["checkout", "--quiet", "--detach", "FETCH_HEAD"], dir);
  }).pipe(Effect.onError(() => fs.remove(existed ? join(dir, ".git") : dir, { recursive: true, force: true }).pipe(Effect.ignore)));

  return "cloned" as const;
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));

const licenseNames = ["LICENSE", "LICENSE.md", "LICENSE.txt", "COPYING"];

/**
 * Copies the folder `path` of `repo` at `ref` into `to`, with the repository's licence when the
 * folder has none of its own, and succeeds with the commit copied. `ref` is a branch, a tag or a
 * full commit SHA: git fetches nothing by an abbreviated SHA.
 */
export const copyFromRepository = Effect.fn("git.copyFromRepository")(function* ({ repo, ref, path }: { repo: string; ref?: string; path: string }, to: string) {
  const checkout = yield* shallowCheckout(repo, ref);

  yield* copyFolder(checkout, path, to);

  return yield* headOf(checkout);
}, Effect.scoped, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));

/**
 * A shallow checkout of `repo` at `ref` in a temporary folder, removed when the scope closes. A
 * failed fetch of what looks like an abbreviated SHA says so.
 */
const shallowCheckout = Effect.fnUntraced(function* (repo: string, ref: string | undefined) {
  const checkout = yield* FileSystem.FileSystem.use(fs => fs.makeTempDirectoryScoped({ prefix: "office-copy-" }));
  const hint = ref !== undefined && /^[0-9a-f]{4,39}$/.test(ref) ? ` (${ref} looks like an abbreviated commit; use the full 40-character SHA)` : "";

  yield* cloneShallow(repo, ref, checkout).pipe(Effect.mapError(error => new OfficeError({ message: `${error.message.trim()}${hint}` })));

  return checkout;
});

/** Copies the folder `path` of a checkout into `to`, with the repository's licence when the folder has none of its own. */
const copyFolder = Effect.fnUntraced(function* (checkout: string, path: string, to: string) {
  const fs = yield* FileSystem.FileSystem;
  const licenses = (folder: string) => Effect.forEach(licenseNames, name => exists(join(folder, name)).pipe(Effect.map(found => (found ? [name] : [])))).pipe(Effect.map(found => found.flat()));

  // Overwriting, as cpSync does.
  yield* fs.copy(join(checkout, path), to, { overwrite: true });

  const [license] = yield* licenses(checkout);

  if (license !== undefined && (yield* licenses(to)).length === 0) {
    yield* fs.copyFile(join(checkout, license), join(to, license));
  }
});

// The same operations without blocking, for sync, which runs several at once while a spinner
// shows them. Each line git prints goes to `line`; on failure the error carries git's stderr, as
// execFileSync's does. `verbose` asks git for its progress meter, which it prints only on request
// when its output isn't a terminal; otherwise git stays quiet and prints only what went wrong.
type GitOptions = { line?: (text: string) => Effect.Effect<void>; verbose?: boolean };

function gitStreamed(args: Array<string>, cwd: string | undefined, { line = () => Effect.void, verbose = false }: GitOptions) {
  const [command, ...rest] = args;
  const flags = verbose && (command === "fetch" || command === "clone") ? ["--progress"] : command === "fetch" || command === "clone" ? ["--quiet"] : [];

  const full = [command, ...flags, ...rest];

  return Effect.asVoid(streamChecked("git", full, { line, started: startGit(full, { cwd }) }));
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
  return yield* git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], dir, { GIT_NO_LAZY_FETCH: "1" }).pipe(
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
    if ((yield* fs.lstat(metadata)).type !== "Directory" || (yield* originProblem(dir, url))) {
      return false;
    }

    return (yield* fs.realPath(yield* git(["rev-parse", "--show-toplevel"], dir))) === (yield* fs.realPath(dir)) &&
      (yield* fs.realPath(yield* git(["rev-parse", "--absolute-git-dir"], dir))) === (yield* fs.realPath(metadata)) &&
      (yield* git(["remote", "get-url", "--all", "origin"], dir)) === (yield* git(["config", "--local", "--get", "remote.origin.url"], dir));
  }).pipe(Effect.orElseSucceed(() => false));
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
    const token = yield* uuid;
    const kept: Array<string> = [];
    let published = false;
    let holdingClaim = false;

    // Git writes the claim's .git while it is still in staging: never into an owner's folder.
    const [folder, owned] = yield* Effect.gen(function* () {
      yield* git(["init", "--quiet", claim]);
      yield* git(["remote", "add", "origin", url], claim);
      yield* fs.writeFileString(join(claim, ".git", claimToken), token, { flag: "wx" });

      return [yield* identity(claim), yield* identity(join(claim, ".git"))];
    }).pipe(Effect.onError(() => fs.remove(work, { recursive: true, force: true }).pipe(Effect.ignore)));

    if (folder === undefined || owned === undefined) {
      return yield* Effect.die(new Error(`the plugin claim at ${claim} vanished as it was made`));
    }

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

      if (!same) {
        return yield* new PluginCheckoutProblem({ message: "plugin destination changed during delivery; nothing was published" });
      }
    });

    /**
     * Moves `path` into `holding` and keeps it there only while `ours` says so. Anything else, which
     * someone substituted, goes straight back without replacing anything; if it cannot, it stays in
     * `holding`, which is then never removed, less Office's own .git if it is in there. Succeeds with
     * whether `path` was ours; a missing path, or one whose parent is no longer a folder, was not.
     */
    const withdraw = (path: string, ours: (held: string) => Effect.Effect<boolean, unknown>, holding: string) => Effect.gen(function* () {
      const moved = yield* rename(path, holding).pipe(Effect.as(true), Effect.catchIf(({ code }) => code === "ENOENT" || code === "ENOTDIR", () => Effect.succeed(false)));

      if (!moved) {
        return false;
      }

      // An entry that cannot be checked, such as a file, is not ours.
      if (yield* ours(holding).pipe(Effect.orElseSucceed(() => false))) {
        return true;
      }

      yield* rename(holding, path).pipe(Effect.catch(() => Effect.gen(function* () {
        const where = `an entry that appeared at ${path} during delivery is kept at ${holding}`;

        kept.push(where);

        // Not Office's .git, or not a folder: left as it is.
        if (yield* ownGit(join(holding, ".git")).pipe(Effect.orElseSucceed(() => false))) {
          yield* fs.remove(join(holding, ".git"), { recursive: true }).pipe(Effect.ignore);
        }

        return yield* new PluginCheckoutProblem({ message: where });
      })));

      return false;
    });

    /** Takes back Office's claim, or else just its `.git`, if still at the destination. */
    const withdrawClaim = Effect.gen(function* () {
      if (yield* withdraw(dir, ownClaim, released)) {
        return yield* fs.remove(released, { recursive: true });
      }

      if (yield* withdraw(metadata, ownGit, heldGit)) {
        yield* fs.remove(heldGit, { recursive: true });
      }
    });

    const deliver = Effect.gen(function* () {
      yield* publish(rename, claim, dir);
      published = true;
      yield* verify;
      yield* gitStreamed(["fetch", "--depth", "1", "origin", ref ?? "HEAD"], dir, {});
      yield* verify;
      yield* fs.makeDirectory(tree);
      yield* git(["--work-tree", tree, "checkout", "--quiet", "--detach", "FETCH_HEAD"], dir);
      yield* verify;

      // One withdrawal of the whole claim, so nothing can be swapped in between two of them.
      if (!(yield* withdraw(dir, ownClaim, released))) {
        return yield* new PluginCheckoutProblem({ message: "plugin destination changed during delivery; kept what appeared there and published nothing" });
      }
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
      if (holdingClaim) {
        yield* fs.remove(released, { recursive: true, force: true });
      }

      // Fails, keeping the staging folder, only while a kept entry is in it.
      yield* removeEmpty(work).pipe(Effect.ignore);
    }).pipe(Effect.orDie);

    return yield* deliver.pipe(
      Effect.catchCause(cause => Effect.gen(function* () {
        // The original failure is the one to report; a kept entry is added below.
        if (published) {
          yield* withdrawClaim.pipe(Effect.ignoreCause);
        }

        // An entry that could not be put back outranks the original failure: it says where it is.
        if (kept.length > 0) {
          return yield* new PluginCheckoutProblem({ message: `${kept.join("; ")}; move it back yourself` });
        }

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

    if (!before) {
      return yield* new PluginCheckoutProblem({ message: "plugin checkout has no commit; left unchanged" });
    }
    yield* gitStreamed(["fetch", "--depth", "1", "origin", ref ?? "HEAD"], dir, options);
    yield* verifyCheckout(); // The fetch may have waited while another process redirected the checkout.
    yield* git(["checkout", "--quiet", "--force", "--detach", "FETCH_HEAD"], dir);

    return (yield* headOf(dir)) === before ? "current" as const : "updated" as const;
  });
}
