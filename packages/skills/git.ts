// Git sources: one checkout per repository and commit under `.office/skills/git/`, never a copy
// in the office's history. A checkout that is there is used as it is, offline; one that isn't is
// fetched at exactly its commit. `office skills update` finds where a track points with
// `git ls-remote`.
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { Effect, FileSystem, Option, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { PackageError } from "@office/core/sdk";
import { highestTag } from "@office/core/sdk/git-tags";
import type { RemoteTag } from "@office/core/sdk/git-tags";
import { redactUrl } from "@office/core/sdk/redact-url";
import { exists } from "./files.ts";

/** Where the package keeps what it fetches and records, inside the office's uncommitted `.office/`. */
export const stateFolder = ".office/skills";

/** Git refused, or couldn't be started; its own output can quote a URL's credentials, so it isn't kept. */
class GitError extends Schema.TaggedError<GitError>()("skills.GitError", { message: Schema.String }) {}

/** Git's output, trimmed, never asking for credentials on a terminal. */
const git = Effect.fnUntraced(function* (args: ReadonlyArray<string>, cwd?: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const command = ChildProcess.make("git", args, { cwd, env: { GIT_TERMINAL_PROMPT: "0" }, extendEnv: true, stdin: "ignore", stdout: "pipe", stderr: "ignore" });

  const [stdout, status] = yield* Effect.scoped(Effect.gen(function* () {
    const child = yield* spawner.spawn(command);

    return yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode], { concurrency: "unbounded" });
  })).pipe(Effect.mapError(() => new GitError({ message: `git ${args[0]} could not run` })));

  if (status !== 0) {
    return yield* new GitError({ message: `git ${args[0]} exited ${status}` });
  }

  return stdout.trim();
});

/** A commit for messages: its first twelve characters. */
export function short(commit: string): string {
  return commit.slice(0, 12);
}

/** Git treats a colon before the first slash as a remote, including scp-style URLs. */
export function repository(office: string, repo: string): string {
  return /^[^/]+:/.test(repo) ? repo : resolve(office, repo);
}

/** The office-relative folder of `repo`'s checkout at `commit`. */
export function checkoutFolder(repo: string, commit: string): string {
  return `${stateFolder}/git/${createHash("sha256").update(repo).digest("hex").slice(0, 16)}/${commit}`;
}

/** The commit a checkout is at, or undefined when it isn't one git can read. */
const head = (dir: string) => git(["rev-parse", "HEAD"], dir).pipe(Effect.orElseSucceed(() => undefined));

/** What is wrong with `repo`'s checkout at `commit` when one is there, read without fetching or writing. */
export const checkoutProblem = Effect.fn("skills.checkoutProblem")(function* (office: string, repo: string, commit: string) {
  const folder = checkoutFolder(repo, commit);
  const dir = join(office, folder);

  if ((yield* exists(dir)) && (yield* head(dir)) !== commit) {
    return `${folder} isn't a checkout of ${short(commit)}; remove it and sync again`;
  }

  return undefined;
});

/** Fetches `repo` at `commit` into `staging` and moves it into place at `dir`. */
const fetchCheckout = Effect.fnUntraced(function* (repo: string, commit: string, staging: string, dir: string) {
  const fs = yield* FileSystem.FileSystem;

  yield* git(["init", "--quiet", staging]);
  // A server that refuses to fetch a commit by its SHA still serves its branches and tags.
  yield* git(["fetch", "--quiet", "--depth", "1", repo, commit], staging).pipe(
    Effect.catch(() => git(["fetch", "--quiet", repo, "+refs/heads/*:refs/remotes/source/*", "+refs/tags/*:refs/tags/*"], staging)),
  );
  yield* git(["-c", "advice.detachedHead=false", "checkout", "--quiet", "--detach", commit], staging);

  if ((yield* head(staging)) !== commit) {
    return yield* new GitError({ message: "the checkout isn't at that commit" });
  }
  yield* fs.makeDirectory(dirname(dir), { recursive: true });
  yield* fs.rename(staging, dir);
});

/**
 * Makes `repo`'s checkout at `commit` present, fetching it only when it is missing. Succeeds with
 * the office-relative folder and whether it was fetched. Fails, leaving nothing behind, when the
 * commit can't be fetched or the folder holds something else.
 */
export const ensureCheckout = Effect.fn("skills.ensureCheckout")(function* (office: string, repo: string, commit: string) {
  const fs = yield* FileSystem.FileSystem;
  const folder = checkoutFolder(repo, commit);
  const dir = join(office, folder);
  const problem = yield* checkoutProblem(office, repo, commit);

  if (problem !== undefined) {
    return yield* new PackageError({ message: problem });
  }

  if (yield* exists(dir)) {
    return { folder, fetched: false };
  }

  yield* fs.makeDirectory(join(office, stateFolder), { recursive: true });
  yield* Effect.scoped(Effect.gen(function* () {
    const staging = yield* fs.makeTempDirectoryScoped({ directory: join(office, stateFolder), prefix: "fetch-" });

    yield* fetchCheckout(repository(office, repo), commit, staging, dir).pipe(
      Effect.mapError(() => new PackageError({ message: `could not fetch ${short(commit)} from ${redactUrl(repo)}; check the repository URL, the commit, the network and this machine's git credentials` })),
    );
  }));

  return { folder, fetched: true };
});

/** A track, resolved: the commit and how it was chosen, for messages. */
export type Resolved = { commit: string; via: string };

/** One line of `git ls-remote`: a full commit, a tab and the ref's name. */
const RemoteRef = Schema.TemplateLiteralParser([Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/)), "\t", Schema.String]);

const remoteRefs = Effect.fnUntraced(function* (repo: string, args: ReadonlyArray<string>) {
  const output = yield* git(["ls-remote", ...args, repo]).pipe(
    Effect.mapError(() => new PackageError({ message: `could not list ${redactUrl(repo)}'s refs; check the repository URL, the network and this machine's git credentials` })),
  );

  return output.split("\n").flatMap((line): Array<RemoteTag> => Option.match(Schema.decodeUnknownOption(RemoteRef)(line), {
    onNone: () => [],
    onSome: ([commit, , name]) => [{ name, commit }],
  }));
});

/** Where `track` of `repo` points now: a branch's commit, or that of the highest stable tag matching a pattern with `*`. */
export const resolveTrack = Effect.fn("skills.resolveTrack")(function* (repo: string, track: string) {
  if (!track.includes("*")) {
    const branch = (yield* remoteRefs(repo, ["--heads"])).find(ref => ref.name === `refs/heads/${track}`);

    if (branch === undefined) {
      return yield* new PackageError({ message: `${redactUrl(repo)} has no branch ${track}` });
    }

    return { commit: branch.commit, via: `branch ${track}` } satisfies Resolved;
  }

  const tags = new Map<string, string>();

  // An annotated tag is listed twice; its peeled line (^{}) names the commit.
  for (const { name, commit } of yield* remoteRefs(repo, ["--tags"])) {
    const tag = name.replace(/^refs\/tags\//, "").replace(/\^\{\}$/, "");

    if (name.endsWith("^{}") || !tags.has(tag)) {
      tags.set(tag, commit);
    }
  }

  const best = highestTag(track, Array.from(tags, ([name, commit]) => ({ name, commit })));

  if (best === undefined) {
    return yield* new PackageError({ message: `no stable SemVer tag of ${redactUrl(repo)} matches ${track}` });
  }

  return { commit: best.tag.commit, via: `tag ${best.tag.name}` } satisfies Resolved;
});

/** A page comparing two commits, for repositories on GitHub. */
export function comparison(repo: string, from: string, to: string): string | undefined {
  const github = /^(?:https:\/\/github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(repo);

  return github === null ? undefined : `https://github.com/${github[1]}/compare/${from}...${to}`;
}
