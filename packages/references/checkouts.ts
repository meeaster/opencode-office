// Read-only checkouts at `references/<name>/`. A missing one is cloned shallow at its ref into a
// staging folder beside it and moved into place; a present one is checked against its declared
// origin, then fetched shallow at its ref, into no ref of its own, and checked out detached. A
// folder that isn't a checkout of its own, a link, a checkout with another origin, or one without a
// commit that holds files is named and left alone. Messages never show a URL's credentials.
import { isAbsolute, join } from "node:path";
import { Clock, Effect, FileSystem, Predicate, Stream } from "effect";
import type { PlatformError } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { ItemResult } from "@office/core/sdk";
import { redactUrl } from "@office/core/sdk/redact-url";
import type { Repository } from "./settings.ts";

/** Where references live, relative to the office root. */
export const checkoutRoot = "references";

/** A checkout's office-relative folder, as sessions and messages show it. */
export function checkoutPath(name: string): string {
  return `${checkoutRoot}/${name}/`;
}

/**
 * Git, never asking for credentials on a terminal; its error stream read only when piped. It leads a
 * session and process group of its own, which the scope's end stops whole: its transport (ssh, a
 * credential helper) and what that started, which Git leaves running when it is signalled, with
 * SIGKILL after a grace.
 */
function git(args: ReadonlyArray<string>, cwd: string, output: "pipe" | "ignore") {
  return ChildProcess.make("git", args, { cwd, env: { GIT_TERMINAL_PROMPT: "0" }, extendEnv: true, detached: true, forceKillAfter: "2 seconds", stdin: "ignore", stdout: "pipe", stderr: output });
}

const text = (stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>) => Stream.mkString(Stream.decodeText(stream));

/** What Git prints, as it prints it, without a network or a write; undefined when Git refuses. */
const gitOutput = Effect.fnUntraced(function* (args: ReadonlyArray<string>, cwd: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  return yield* Effect.scoped(Effect.gen(function* () {
    const child = yield* spawner.spawn(git(args, cwd, "ignore"));
    const [stdout, status] = yield* Effect.all([text(child.stdout), child.exitCode], { concurrency: "unbounded" });

    return status === 0 ? stdout : undefined;
  })).pipe(Effect.orElseSucceed(() => undefined));
});

/** `gitOutput`, trimmed: for a value Git prints on a line of its own. */
const gitValue = (args: ReadonlyArray<string>, cwd: string) => gitOutput(args, cwd).pipe(Effect.map(output => output?.trim()));

/** What is at a reference's folder: nothing, a checkout of its own, or something else, said. */
export type Found = { kind: "missing" } | { kind: "checkout" } | { kind: "other"; problem: string };

/** Whether a failed stat found nothing at the path: none there, or a folder on the way is a file. */
function nothingThere(error: PlatformError.PlatformError): boolean {
  const { reason } = error;

  if (Predicate.isTagged(reason, "NotFound")) {
    return true;
  }

  return Predicate.isTagged(reason, "BadResource") && reason.cause instanceof Error && "code" in reason.cause && reason.cause.code === "ENOTDIR";
}

const lstatAt = (path: string) => FileSystem.FileSystem.use(fs => fs.lstat(path)).pipe(Effect.catchIf(nothingThere, () => Effect.succeed(undefined)));

const foundOther = (problem: string): Found => ({ kind: "other", problem });

/** What is at `references/<name>/` in the office at `office`, read without a network or a write. */
export const inspect = Effect.fn("references.inspect")(function* (office: string, name: string) {
  const fs = yield* FileSystem.FileSystem;
  const root = join(office, checkoutRoot);
  const dir = join(root, name);

  if ((yield* lstatAt(root))?.type === "SymbolicLink") {
    return foundOther(`is inside ${checkoutRoot}/, which is a link; sync writes only to folders of the office's own`);
  }
  const entry = yield* lstatAt(dir);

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

  return { kind: "checkout" } satisfies Found;
});

/** Whether Git reads `url` as a local path: no `scheme://` and no `host:` before its first slash. */
function localPath(url: string): boolean {
  return !/^[a-z][a-z0-9+.-]*:\/\//i.test(url) && (isAbsolute(url) || !/^[^/]*:/.test(url));
}

/**
 * The repository a local `url` leads to from the checkout `dir`, as Git reaches it: Git changes into
 * it itself (`-C`), so the system resolves links before `..`, which a path module or a spawn's
 * working folder would collapse first. Undefined when nothing Git reads is there.
 */
const repositoryOf = (url: string, dir: string) => gitValue(["-C", url, "rev-parse", "--absolute-git-dir"], dir);

/**
 * Why the checkout at `dir` doesn't fetch from the declared `url`, or undefined when it does: its
 * one origin, as Git's config holds it, must be the declared URL, or, both being local paths, lead
 * to the same existing folder.
 */
export const originProblem = Effect.fn("references.originProblem")(function* (dir: string, url: string) {
  const configured = (yield* gitOutput(["config", "--null", "--get-all", "remote.origin.url"], dir))?.split("\0").slice(0, -1) ?? [];

  if (configured.length === 0) {
    return redactUrl(`has no origin remote; the declared origin is ${url}`);
  }

  if (configured.length > 1) {
    return redactUrl(`has more than one origin URL; the declared origin is ${url}`);
  }
  const [actual] = configured;

  if (actual === url) {
    return undefined;
  }

  if (localPath(actual) && localPath(url)) {
    const [at, declared] = [yield* repositoryOf(actual, dir), yield* repositoryOf(url, dir)];

    if (at !== undefined && at === declared) {
      return undefined;
    }
  }

  return redactUrl(`has origin ${actual}, not the declared ${url}`);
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

const done = (summary: string): ItemResult => ({ ok: true, summary });

const stopped = (reason: string): ItemResult => ({ ok: false, reason });

/** Runs each Git command in `dir` in turn; the first failure's line, or undefined when all succeed. */
const steps = Effect.fnUntraced(function* (commands: ReadonlyArray<ReadonlyArray<string>>, dir: string, output: (line: string) => void) {
  for (const args of commands) {
    const failed = yield* streamed(args, dir, output);

    if (failed !== undefined) {
      return failed;
    }
  }

  return undefined;
});

/**
 * Clones a missing reference or updates a present one to its ref; any other folder is named and
 * left as it is. `verbose` shows Git's progress meter, otherwise Git prints only what went wrong.
 */
export const refresh = Effect.fn("references.refresh")(function* (office: string, reference: Repository, output: (line: string) => void, verbose: boolean) {
  const fs = yield* FileSystem.FileSystem;
  const root = join(office, checkoutRoot);
  const dir = join(root, reference.name);
  const ref = reference.ref ?? "HEAD";
  const progress = verbose ? "--progress" : "--quiet";
  // Into FETCH_HEAD alone, whatever the checkout's own fetch configuration maps; `--` keeps a ref
  // from reading as an option.
  const fetch = ["fetch", progress, "--depth", "1", "--no-tags", "--refmap=", "--", "origin", ref];
  const checkout = ["checkout", "--quiet", "--force", "--detach", "FETCH_HEAD"];
  const found = yield* inspect(office, reference.name);
  const refused = (reason: string) => stopped(`${checkoutPath(reference.name)} ${reason}; not updated, and left as it is`);

  if (found.kind === "other") {
    return refused(found.problem);
  }

  if (found.kind === "missing") {
    yield* fs.makeDirectory(root, { recursive: true });
    // Beside its place, so the move is one rename and a relative local URL reads the same from both.
    const staging = yield* fs.makeTempDirectory({ directory: root, prefix: `.office-${reference.name}-` });

    return yield* Effect.gen(function* () {
      const failed = yield* steps([["init", "--quiet"], ["remote", "add", "--", "origin", reference.url], fetch, checkout], staging, output);

      if (failed !== undefined) {
        return stopped(failed);
      }

      if ((yield* inspect(office, reference.name)).kind !== "missing") {
        return refused("appeared while it was cloned");
      }
      yield* fs.rename(staging, dir);

      return done(reference.ref === undefined ? "cloned" : `cloned at ${reference.ref}`);
    }).pipe(Effect.ensuring(fs.remove(staging, { recursive: true, force: true }).pipe(Effect.ignore)));
  }

  const problem = yield* originProblem(dir, reference.url);

  if (problem !== undefined) {
    return refused(problem);
  }
  const before = yield* gitValue(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], dir);

  // A forced checkout would overwrite the files of a checkout without a commit.
  if (before === undefined && (yield* fs.readDirectory(dir)).some(name => name !== ".git")) {
    return refused("has no commit and holds files besides .git; move it aside so sync can clone it afresh");
  }
  const failed = yield* steps([fetch, checkout], dir, output);

  if (failed !== undefined) {
    return stopped(failed);
  }

  return done((yield* gitValue(["rev-parse", "HEAD"], dir)) === before ? "current" : reference.ref === undefined ? "updated" : `updated to ${reference.ref}`);
});
