// Working checkouts at `repos/<name>/`. Sync clones a missing one, at its declared ref, and
// afterwards only fetches it into its remote-tracking branches: never a pull, branch switch,
// reset, tag, prune or submodule, so the owner's branches, commits, index and files stay as they
// are. Before any network command it checks that the folder is a checkout of its own (not a
// folder inside the office's repository), reached without a link and keeping its Git metadata
// under `repos/`, and that Git fetches its origin from where the declared URL leads; anything else
// is named and left alone. Messages never show a URL's credentials.
import { isAbsolute, join, resolve, sep } from "node:path";
import { Clock, Effect, FileSystem, Predicate, Semaphore, Stream } from "effect";
import type { PlatformError } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { ItemResult } from "@office/core/sdk";
import { redactUrl } from "@office/core/sdk/redact-url";
import { checkoutPath, checkoutRoot } from "./settings.ts";
import type { Entry } from "./settings.ts";

/** Git, never asking for credentials on a terminal; its output streams read only when piped. */
function git(args: ReadonlyArray<string>, cwd: string, output: "pipe" | "ignore") {
  return ChildProcess.make("git", args, { cwd, env: { GIT_TERMINAL_PROMPT: "0" }, extendEnv: true, stdin: "ignore", stdout: "pipe", stderr: output });
}

const text = (stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>) => Stream.mkString(Stream.decodeText(stream));

/** Reads from Git without a network or a write; undefined when Git refuses. */
const gitValue = Effect.fnUntraced(function* (args: ReadonlyArray<string>, cwd: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  return yield* Effect.scoped(Effect.gen(function* () {
    const child = yield* spawner.spawn(git(args, cwd, "ignore"));
    const [stdout, status] = yield* Effect.all([text(child.stdout), child.exitCode], { concurrency: "unbounded" });

    return status === 0 ? stdout.trim() : undefined;
  })).pipe(Effect.orElseSucceed(() => undefined));
});

/** What is at a checkout's folder: nothing, a checkout of its own, or something else, said. */
export type Found = { kind: "missing" } | { kind: "checkout"; common?: string } | { kind: "other"; problem: string };

/** Whether a failed stat found nothing at the path: none there, or a folder on the way is a file. */
function nothingThere(error: PlatformError.PlatformError): boolean {
  const { reason } = error;

  if (Predicate.isTagged(reason, "NotFound")) {
    return true;
  }

  return Predicate.isTagged(reason, "BadResource") && reason.cause instanceof Error && "code" in reason.cause && reason.cause.code === "ENOTDIR";
}

/** What is at `path`, through a link with `follow`; undefined when nothing is. */
const entryAt = Effect.fnUntraced(function* (path: string, follow: boolean) {
  const fs = yield* FileSystem.FileSystem;

  return yield* (follow ? fs.stat(path) : fs.lstat(path)).pipe(Effect.catchIf(nothingThere, () => Effect.succeed(undefined)));
});

/** Whether `path` is `folder` or inside it, both resolved through links. */
const within = Effect.fnUntraced(function* (path: string, folder: string) {
  const real = yield* (yield* FileSystem.FileSystem).realPath(path);

  return real === folder || real.startsWith(folder + sep);
});

const foundOther = (problem: string): Found => ({ kind: "other", problem });

/**
 * What is at `repos/<name>/` in the office at `office`, read without a network or a write. For a
 * checkout sync manages (`managed`, one with a URL), a link at `repos/` or at the folder, or Git
 * metadata outside `repos/`, is something else: sync's writes stay inside `repos/`. A local-only
 * checkout is the owner's, wherever it leads.
 */
export const inspect = Effect.fn("repos.inspect")(function* (office: string, name: string, managed: boolean) {
  const fs = yield* FileSystem.FileSystem;
  const root = join(office, checkoutRoot);
  const dir = join(root, name);

  if (managed && (yield* entryAt(root, false))?.type === "SymbolicLink") {
    return foundOther(`is inside ${checkoutRoot}/, which is a link; sync writes only to folders of the office's own`);
  }
  const entry = yield* entryAt(dir, !managed);

  if (entry === undefined) {
    return { kind: "missing" } satisfies Found;
  }

  if (entry.type === "SymbolicLink") {
    return foundOther("is a link; sync writes only to folders of the office's own");
  }

  if (entry.type !== "Directory") {
    return foundOther("is not a folder");
  }
  const top = yield* gitValue(["rev-parse", "--show-toplevel"], dir);

  // A plain folder answers with the office's repository, so only a checkout rooted here counts.
  if (top === undefined || (yield* fs.realPath(top)) !== (yield* fs.realPath(dir))) {
    return foundOther("is not a Git checkout of its own");
  }

  if (!managed) {
    return { kind: "checkout" } satisfies Found;
  }
  // A fetch writes refs and objects into the checkout's metadata: a linked worktree's common
  // folder included, which may be another checkout under repos/, never a folder elsewhere.
  const metadata = (yield* gitValue(["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"], dir))?.split("\n");
  const inside = yield* fs.realPath(root);
  const outside = foundOther(`keeps its Git metadata outside ${checkoutRoot}/; sync writes only to folders of the office's own`);

  if (metadata === undefined || metadata.length !== 2) {
    return outside;
  }

  for (const path of metadata) {
    if (!(yield* fs.exists(path)) || !(yield* within(path, inside))) {
      return outside;
    }
  }

  return { kind: "checkout", common: yield* fs.realPath(metadata[1]) } satisfies Found;
});

/** Whether Git reads `url` as a local path: no `scheme://` and no `host:` before its first slash. */
function localPath(url: string): boolean {
  return !/^[a-z][a-z0-9+.-]*:\/\//i.test(url) && (isAbsolute(url) || !/^[^/]*:/.test(url));
}

/** `url` as one comparable location: a local path resolved from `base`, where Git reads it from. */
const location = Effect.fnUntraced(function* (url: string, base: string) {
  if (!localPath(url)) {
    return url;
  }
  const fs = yield* FileSystem.FileSystem;
  const path = resolve(base, url);

  return (yield* fs.exists(path)) ? yield* fs.realPath(path) : path;
});

/**
 * Why the checkout at `dir` doesn't fetch from the declared `url`, or undefined when it does. Its
 * origin as configured (the first `remote.origin.url`, which Git fetches from) must be the declared
 * URL, and where Git's `url.<base>.insteadOf` rules send the origin, read in the checkout, must be
 * where they send the declared URL, read in the office as the clone did. A relative declared path
 * is the office's, as the clone read it; one in the checkout's config is its own.
 */
export const originProblem = Effect.fn("repos.originProblem")(function* (office: string, dir: string, url: string) {
  // An empty value resets the list, as Git reads it.
  const values = ((yield* gitValue(["config", "--get-all", "remote.origin.url"], dir)) ?? "").split("\n");
  const configured = values.slice(values.lastIndexOf("") + 1)[0];

  if (configured === undefined) {
    return `has no origin remote; office.ts declares ${redactUrl(url)}`;
  }

  if ((yield* location(configured, dir)) !== (yield* location(url, office))) {
    return redactUrl(`has origin ${configured}, not the declared ${url}`);
  }
  const fetches = yield* gitValue(["ls-remote", "--get-url", "--", "origin"], dir);
  // Where the declared URL leads as the clone read it: from the office, not the checkout's own rules.
  const declared = yield* gitValue(["ls-remote", "--get-url", "--", url], office);

  if (fetches === undefined || declared === undefined || (yield* location(fetches, dir)) !== (yield* location(declared, office))) {
    return redactUrl(`fetches origin from ${fetches ?? "nowhere Git can say"}, not from ${declared ?? url}, where the declared ${url} leads (Git's url.insteadOf rules)`);
  }

  return undefined;
});

/**
 * Runs Git, sending each line it prints to `output` as it arrives; a progress meter's updates (a
 * line ended by a carriage return) at most once a second. Succeeds with its first fatal line when it
 * fails. Credentials in URLs are never shown.
 */
const streamed = Effect.fnUntraced(function* (args: ReadonlyArray<string>, cwd: string, output: (line: string) => void) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const lines: Array<string> = [];

  const show = (line: string) => {
    if (line.trim() === "") {
      return;
    }
    const safe = redactUrl(line);

    lines.push(safe);
    output(safe);
  };

  const read = Effect.fnUntraced(function* (stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>) {
    let pending = "";
    let meter = -Infinity;

    yield* Stream.decodeText(stream).pipe(Stream.runForEach(chunk => Effect.gen(function* () {
      // Each piece with the separator that ended it; the last may be a line still being written.
      const pieces = (pending + chunk).split(/(\r\n|\r|\n)/);

      pending = pieces.pop() ?? "";

      for (let index = 0; index < pieces.length; index += 2) {
        if (pieces[index + 1] === "\r") {
          const now = yield* Clock.currentTimeMillis;

          if (now - meter < 1000) {
            continue;
          }
          meter = now;
        }

        show(pieces[index]);
      }
    })));
    show(pending);
  });

  const status = yield* Effect.scoped(Effect.gen(function* () {
    const child = yield* spawner.spawn(git(args, cwd, "pipe"));
    const [, , exit] = yield* Effect.all([read(child.stdout), read(child.stderr), child.exitCode], { concurrency: "unbounded" });

    return exit;
  }));

  if (status === 0) {
    return undefined;
  }

  return lines.find(line => line.startsWith("fatal:")) ?? lines.at(-1) ?? `git ${args[0]} exited ${status}`;
});

/** How far HEAD is behind its upstream after a fetch, as a note; empty when even or without one. */
const behind = Effect.fnUntraced(function* (dir: string) {
  const count = yield* gitValue(["rev-list", "--count", "HEAD..@{upstream}"], dir);

  return count === undefined || count === "0" ? "" : `; ${count} new upstream ${count === "1" ? "commit" : "commits"} not merged`;
});

// Linked worktrees update the same remote-tracking refs, even when their working folders differ,
// so fetches that share Git metadata run one at a time, across this process's sync items.
const fetching = new Map<string, Semaphore.Semaphore>();

function fetchTurn(common: string): Semaphore.Semaphore {
  const turn = fetching.get(common) ?? Semaphore.makeUnsafe(1);

  fetching.set(common, turn);

  return turn;
}

const done = (summary: string): ItemResult => ({ ok: true, summary });

const stopped = (reason: string): ItemResult => ({ ok: false, reason });

/**
 * Clones a missing remote checkout or fetches the declared one; any other folder is named and left
 * as it is. `verbose` shows Git's progress meter, otherwise Git prints only what went wrong.
 */
export const syncCheckout = Effect.fn("repos.syncCheckout")(function* (office: string, entry: Entry & { url: string }, output: (line: string) => void, verbose: boolean) {
  const fs = yield* FileSystem.FileSystem;
  const dir = join(office, checkoutRoot, entry.name);
  const found = yield* inspect(office, entry.name, true);
  const progress = verbose ? "--progress" : "--quiet";

  if (found.kind === "missing") {
    yield* fs.makeDirectory(join(office, checkoutRoot), { recursive: true });
    const failed = yield* streamed(["clone", progress, ...(entry.ref === undefined ? [] : ["--branch", entry.ref]), "--", entry.url, dir], office, output);

    return failed === undefined ? done(entry.ref === undefined ? "cloned" : `cloned at ${entry.ref}`) : stopped(failed);
  }

  const refused = (reason: string) => stopped(`${checkoutPath(entry.name)} ${reason}; not fetched, and left as it is`);

  if (found.kind === "other") {
    return refused(found.problem);
  }
  const problem = yield* originProblem(office, dir, entry.url);

  if (problem !== undefined) {
    return refused(problem);
  }
  // Only into remote-tracking branches, whatever the checkout's own fetch configuration maps.
  const fetch = streamed(["fetch", progress, "--no-tags", "--no-prune", "--recurse-submodules=no", "--refmap=", "origin", "+refs/heads/*:refs/remotes/origin/*"], dir, output);
  const failed = yield* fetchTurn(found.common ?? dir).withPermits(1)(fetch);

  return failed === undefined ? done(`fetched${yield* behind(dir)}`) : stopped(failed);
});
