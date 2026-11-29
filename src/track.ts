// What a tracked pin moves to: the commit a branch names, or the commit of the highest stable
// SemVer tag matching a pattern such as `v2.*`. Read with `git ls-remote`, so any Git host works
// and no release API is involved; `office packages update` records the full commit SHA it returns.
import { Effect, Stream } from "effect";
import { ChildProcess } from "effect/process";

import { highestTag, type RemoteTag } from "../sdk/git-tags.ts";
import { redactUrl } from "../sdk/redact-url.ts";
import { OfficeError } from "./office.ts";
import { CommandFailed } from "./report/index.ts";

/** A tracked ref, resolved: the full commit SHA and how it was chosen, for messages. */
export type Resolved = { commit: string; via: string };

/** Whether `track` is a tag pattern rather than a branch. */
function isTagPattern(track: string): boolean {
  return track.includes("*");
}

const lsRemote = Effect.fnUntraced(function* (repo: string, args: string[], patterns: string[] = []) {
  // These lines are data, not progress messages: a repository can list thousands of tags. The
  // child shares this process group, so Ctrl+C reaches it as it does the CLI.
  const result = yield* Effect.scoped(Effect.gen(function* () {
    const child = yield* ChildProcess.make("git", ["ls-remote", ...args, repo, ...patterns], { env: { GIT_TERMINAL_PROMPT: "0" }, extendEnv: true, stdin: "ignore", detached: false });
    const [stdout, stderr, status] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode], { concurrency: "unbounded" });

    return { status: Number(status), stdout, stderr };
  })).pipe(Effect.catchTag("PlatformError", error => Effect.succeed({ status: 1, stdout: "", stderr: error.message })));

  if (result.status !== 0) return yield* new CommandFailed(["git", "ls-remote", ...args, redactUrl(repo), ...patterns], { ...result, stderr: redactUrl(result.stderr) });

  return result.stdout.split("\n").flatMap((line): RemoteTag[] => {
    const [commit, name] = line.split("\t");

    return commit !== undefined && name !== undefined && /^[0-9a-f]{40,64}$/.test(commit) ? [{ name, commit }] : [];
  });
});

/** The tags of `repo`, each at the commit it points to (an annotated tag's own commit, not the tag object). */
const remoteTags = Effect.fnUntraced(function* (repo: string) {
  const tags = new Map<string, string>();

  for (const { name, commit } of yield* lsRemote(repo, ["--tags"])) {
    const peeled = name.endsWith("^{}");
    const tag = name.replace(/^refs\/tags\//, "").replace(/\^\{\}$/, "");

    if (peeled || !tags.has(tag)) tags.set(tag, commit);
  }

  return [...tags].map(([name, commit]): RemoteTag => ({ name, commit }));
});

/**
 * Where `track` of `repo` is now: the branch's commit, or the highest stable tag matching the
 * pattern. Fails with a message saying what was looked for when nothing matches.
 */
export const resolveTrack = Effect.fn("track.resolveTrack")(function* (repo: string, track: string) {
  if (!isTagPattern(track)) {
    const branch = (yield* lsRemote(repo, ["--heads"])).find((ref) => ref.name === `refs/heads/${track}`);

    if (branch === undefined) return yield* new OfficeError({ message: `${redactUrl(repo)} has no branch ${track}` });

    return { commit: branch.commit, via: `branch ${track}` } satisfies Resolved;
  }

  const tags = yield* remoteTags(repo);
  const found = highestTag(track, tags);

  if (found === undefined) return yield* new OfficeError({ message: `no stable SemVer tag of ${redactUrl(repo)} matches ${track} (of ${tags.length} ${tags.length === 1 ? "tag" : "tags"}; prereleases don't count)` });

  return { commit: found.tag.commit, via: `tag ${found.tag.name}, the highest of ${found.matched} stable ${found.matched === 1 ? "tag" : "tags"} matching ${track}` } satisfies Resolved;
});

/**
 * Where an untracked ref of `repo` points now, always as a commit (an annotated tag peeled to the
 * commit it names). A bare name is a tag before a branch of the same name, as git fetch prefers;
 * `tags/X` and `refs/tags/X` name only tag X, `heads/X` and `refs/heads/X` only branch X, and any
 * other `refs/...` that ref exactly. Fails when the repository has no such ref.
 */
export const resolveRef = Effect.fn("track.resolveRef")(function* (repo: string, ref: string) {
  const qualified = /^(?:refs\/)?(tags|heads)\/(.+)$/.exec(ref);
  const kind = qualified?.[1] === "tags" ? "tag" : qualified?.[1] === "heads" ? "branch" : undefined;
  const name = qualified?.[2] ?? ref;

  const candidates: { full: string; via: string }[] = ref.startsWith("refs/") && kind === undefined
    ? [{ full: ref, via: ref }]
    : [...(kind !== "branch" ? [{ full: `refs/tags/${name}`, via: `tag ${name}` }] : []), ...(kind !== "tag" ? [{ full: `refs/heads/${name}`, via: `branch ${name}` }] : [])];

  const refs = yield* lsRemote(repo, [], candidates.flatMap(({ full }) => [full, `${full}^{}`]));
  const find = (full: string) => refs.find((item) => item.name === full)?.commit;

  for (const { full, via } of candidates) {
    const commit = find(`${full}^{}`) ?? find(full);

    if (commit !== undefined) return { commit, via } satisfies Resolved;
  }

  return yield* new OfficeError({ message: `${redactUrl(repo)} has no ${kind ?? (ref.startsWith("refs/") ? "ref" : "tag or branch")} ${name}` });
});

/** A commit for messages: its first twelve characters. */
export function short(commit: string): string {
  return /^[0-9a-f]{40,64}$/.test(commit) ? commit.slice(0, 12) : commit;
}
