// What the references package does to one checkout, with a local bare upstream: a shallow clone at
// the declared ref, then updates to it; and what it refuses and leaves alone.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as BunServices from "@effect/platform-bun/BunServices";
import { Effect, Fiber } from "effect";
import { git } from "../../../test/support/git.ts";
import { run } from "../../../test/support/effect.ts";
import { alive, hangingCommand } from "../../../test/support/hanging.ts";
import { inspect, originProblem, refresh } from "../checkouts.ts";

let root: string;
let office: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "office-references-"));
  office = join(root, "office");
  mkdirSync(office);
  git(["init", "-q", office]);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function commit(repo: string, file: string, text: string) {
  writeFileSync(join(repo, file), text);
  git(["add", "-A"], repo);
  git(["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", file], repo);
}

/** A bare upstream with `main` and a `release` branch one commit ahead; its work tree pushes to it. */
function upstream() {
  const work = join(root, "work");
  const bare = join(root, "upstream.git");

  mkdirSync(work);
  git(["init", "-q", "-b", "main", work]);
  commit(work, "README.md", "main\n");
  git(["checkout", "-q", "-b", "release"], work);
  commit(work, "RELEASE.md", "release\n");
  git(["clone", "-q", "--bare", work, bare]);
  git(["remote", "add", "origin", bare], work);

  return { work, url: `file://${bare}` };
}

const refreshed = (name: string, url: string, ref?: string, lines: Array<string> = []) => run(refresh(office, ref === undefined ? { name, url } : { name, url, ref }, line => lines.push(line), false));

test("a missing reference is cloned shallow at its ref, detached; later runs move it to the ref's newest commit", async () => {
  const { work, url } = upstream();
  const dir = join(office, "references/docs");

  expect(await refreshed("docs", url, "release")).toEqual({ ok: true, summary: "cloned at release" });
  expect(git(["rev-parse", "HEAD"], dir)).toBe(git(["rev-parse", "release"], work));
  expect(git(["rev-parse", "--is-shallow-repository"], dir)).toBe("true");
  expect(() => git(["symbolic-ref", "-q", "HEAD"], dir)).toThrow();
  // The staging folder is gone: only the checkout is under references/.
  expect(readdirSync(join(office, "references"))).toEqual(["docs"]);
  expect(await refreshed("docs", url, "release")).toEqual({ ok: true, summary: "current" });

  commit(work, "RELEASE.md", "moved\n");
  git(["push", "-q", "origin", "release"], work);
  expect(await refreshed("docs", url, "release")).toEqual({ ok: true, summary: "updated to release" });
  expect(git(["rev-parse", "HEAD"], dir)).toBe(git(["rev-parse", "release"], work));
  // Without a ref, the remote's default branch.
  expect(await refreshed("plain", url)).toEqual({ ok: true, summary: "cloned" });
  expect(git(["rev-parse", "HEAD"], join(office, "references/plain"))).toBe(git(["rev-parse", "HEAD"], join(root, "upstream.git")));
});

test("a failed clone leaves nothing behind and names Git's fatal line", async () => {
  const { url } = upstream();
  const lines: Array<string> = [];
  const result = await refreshed("docs", url, "missing-branch", lines);

  expect(result.ok).toBe(false);
  expect(!result.ok && result.reason).toContain("missing-branch");
  expect(lines.some(line => line.includes("missing-branch"))).toBe(true);
  expect(readdirSync(join(office, "references"))).toEqual([]);
});

test("a folder that isn't a checkout of its own, a link, or a checkout with another origin is named and left alone", async () => {
  const { url } = upstream();
  const other = join(root, "other.git");

  git(["init", "-q", "--bare", other]);
  mkdirSync(join(office, "references/plain"), { recursive: true });
  writeFileSync(join(office, "references/plain/keep.md"), "mine\n");
  symlinkSync(join(root, "work"), join(office, "references/linked"));
  await refreshed("moved", url);
  git(["remote", "set-url", "origin", `file://${other}`], join(office, "references/moved"));
  const before = git(["rev-parse", "HEAD"], join(office, "references/moved"));

  expect(await refreshed("plain", url)).toEqual({ ok: false, reason: "references/plain/ is not a Git checkout of its own; not updated, and left as it is" });
  expect(await refreshed("linked", url)).toEqual({ ok: false, reason: "references/linked/ is a link; sync writes only to folders of the office's own; not updated, and left as it is" });
  expect(await refreshed("moved", url)).toEqual({ ok: false, reason: `references/moved/ has origin file://${other}, not the declared ${url}; not updated, and left as it is` });
  expect(existsSync(join(office, "references/plain/.git"))).toBe(false);
  expect(git(["rev-parse", "HEAD"], join(office, "references/moved"))).toBe(before);
  expect(await run(inspect(office, "absent"))).toEqual({ kind: "missing" });
});

test("an origin matches when it is the declared URL, or a local path leading to the same folder; credentials are never shown", async () => {
  const { url } = upstream();
  const bare = url.slice("file://".length);

  await refreshed("docs", url);
  const dir = join(office, "references/docs");

  expect(await run(originProblem(dir, url))).toBeUndefined();
  git(["remote", "set-url", "origin", bare], dir);
  expect(await run(originProblem(dir, join(root, "work/../upstream.git")))).toBeUndefined();
  git(["remote", "set-url", "origin", "https://user:secret@example.com/repo.git"], dir);
  expect(await run(originProblem(dir, url))).toBe(`has origin https://***@example.com/repo.git, not the declared ${url}`);
});

test("a local origin is compared as the file system resolves it, links before .., and as Git's config holds it", async () => {
  const { url } = upstream();
  const bare = url.slice("file://".length);

  // `link/..` is `far/`, which holds another upstream.git: lexically `root/upstream.git`, it isn't.
  mkdirSync(join(root, "far/sub"), { recursive: true });
  git(["init", "-q", "--bare", join(root, "far/upstream.git")]);
  symlinkSync(join(root, "far/sub"), join(root, "link"));
  await refreshed("docs", url);
  const dir = join(office, "references/docs");

  git(["remote", "set-url", "origin", bare], dir);
  expect(await run(originProblem(dir, `${root}/link/../upstream.git`))).toBe(`has origin ${bare}, not the declared ${root}/link/../upstream.git`);
  // A value Git reads with its trailing space is another location.
  git(["remote", "set-url", "origin", `${bare} `], dir);
  expect(await run(originProblem(dir, bare))).toBe(`has origin ${bare} , not the declared ${bare}`);
});

test("an update fetches into no ref of the checkout's own, whatever its fetch configuration maps", async () => {
  const { work, url } = upstream();
  const dir = join(office, "references/docs");

  await refreshed("docs", url, "release");
  git(["config", "--replace-all", "remote.origin.fetch", "+refs/heads/*:refs/heads/mirror/*"], dir);
  git(["branch", "-q", "mirror/release", "HEAD"], dir);
  const kept = git(["rev-parse", "mirror/release"], dir);

  commit(work, "RELEASE.md", "moved\n");
  git(["push", "-q", "origin", "release"], work);
  expect(await refreshed("docs", url, "release")).toEqual({ ok: true, summary: "updated to release" });
  expect(git(["rev-parse", "HEAD"], dir)).toBe(git(["rev-parse", "release"], work));
  expect(git(["rev-parse", "mirror/release"], dir)).toBe(kept);
  expect(git(["for-each-ref", "--format=%(refname)"], dir).split("\n")).toEqual(["refs/heads/mirror/release"]);
});

test("a checkout without a commit is filled when it holds only .git, and refused, untouched, when it holds files", async () => {
  const { url } = upstream();
  const make = (name: string) => {
    const dir = join(office, "references", name);

    mkdirSync(dir, { recursive: true });
    git(["init", "-q", dir]);
    git(["remote", "add", "origin", url], dir);

    return dir;
  };

  const empty = make("empty");

  expect(await refreshed("empty", url, "release")).toEqual({ ok: true, summary: "updated to release" });
  expect(readFileSync(join(empty, "RELEASE.md"), "utf8")).toBe("release\n");

  const mine = make("mine");

  writeFileSync(join(mine, "RELEASE.md"), "my notes\n");
  expect(await refreshed("mine", url, "release")).toEqual({ ok: false, reason: "references/mine/ has no commit and holds files besides .git; move it aside so sync can clone it afresh; not updated, and left as it is" });
  expect(readFileSync(join(mine, "RELEASE.md"), "utf8")).toBe("my notes\n");
});

test("a ref is never read as an option to Git", async () => {
  const { url } = upstream();
  const marker = join(root, "ran");
  const result = await refreshed("dash", url, `--upload-pack=touch ${marker}`);

  expect(result.ok).toBe(false);
  expect(existsSync(marker)).toBe(false);
  expect(readdirSync(join(office, "references"))).toEqual([]);
});

test("an interrupted update stops Git's transport and what it started", async () => {
  const helper = hangingCommand(root);
  const dir = join(office, "references/remote");
  const allowed = process.env.GIT_ALLOW_PROTOCOL;

  mkdirSync(dir, { recursive: true });
  git(["init", "-q", dir]);
  git(["remote", "add", "origin", "ssh://example.invalid/repo.git"], dir);
  git(["config", "core.sshCommand", helper.script], dir);
  git(["config", "ssh.variant", "simple"], dir);
  // The test launcher allows Git only file URLs.
  process.env.GIT_ALLOW_PROTOCOL = "file:ssh";

  try {
    const fiber = Effect.runFork(refresh(office, { name: "remote", url: "ssh://example.invalid/repo.git" }, () => {}, false).pipe(Effect.provide(BunServices.layer)));
    const [script, sleeper] = await helper.started;

    expect([alive(script), alive(sleeper)]).toEqual([true, true]);
    await Effect.runPromise(Fiber.interrupt(fiber));
    expect(await helper.exitedWithin(3000)).toBe(true);
    expect([alive(script), alive(sleeper)]).toEqual([false, false]);
  } finally {
    process.env.GIT_ALLOW_PROTOCOL = allowed;
    await helper.cleanup();
  }
});
