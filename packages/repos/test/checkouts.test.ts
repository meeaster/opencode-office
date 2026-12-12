// What the repos package does to one checkout, with a local bare upstream: a clone at the declared
// ref, then fetches only; and what it shows of a URL: never the credentials in it, wherever Git or
// a checkout's config put them.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redactUrl } from "@office/core/sdk/redact-url";
import { git } from "../../../test/support/git.ts";
import { run } from "../../../test/support/effect.ts";
import { inspect, syncCheckout } from "../checkouts.ts";

let root: string;
let office: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "office-repos-"));
  office = join(root, "office");
  mkdirSync(office);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function commit(repo: string, file: string, text: string) {
  writeFileSync(join(repo, file), text);
  git(["add", "-A"], repo);
  git(["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", file], repo);
}

/** A bare upstream with `main` and a `release` branch one commit ahead; its work tree, on `release`, pushes to it. */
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

test("sync clones a missing checkout at its ref, then only fetches, saying what upstream has that isn't merged; a failing Git names its fatal line", async () => {
  const { work, url } = upstream();
  const lines: Array<string> = [];
  const sync = (name: string, from: string, ref?: string) => run(syncCheckout(office, ref === undefined ? { name, description: name, url: from } : { name, description: name, url: from, ref }, line => lines.push(line), false));

  expect(await sync("alpha", url, "release")).toEqual({ ok: true, summary: "cloned at release" });
  expect(git(["symbolic-ref", "--short", "HEAD"], join(office, "repos/alpha"))).toBe("release");
  expect(await sync("alpha", url, "release")).toEqual({ ok: true, summary: "fetched" });
  commit(work, "RELEASE.md", "moved\n");
  git(["push", "-q", "origin", "release"], work);
  expect(await sync("alpha", url, "release")).toEqual({ ok: true, summary: "fetched; 1 new upstream commit not merged" });
  expect(git(["rev-parse", "HEAD"], join(office, "repos/alpha"))).not.toBe(git(["rev-parse", "HEAD"], work));
  // Quiet Git prints nothing while it succeeds.
  expect(lines).toEqual([]);

  const gone = await sync("gone", `file://${root}/absent.git`);

  expect(gone).toEqual({ ok: false, reason: `fatal: '${root}/absent.git' does not appear to be a git repository` });
  expect(lines[0]).toBe(`fatal: '${root}/absent.git' does not appear to be a git repository`);
});

test("a folder that isn't a checkout of its own is named and left alone", async () => {
  const { url } = upstream();

  mkdirSync(join(office, "repos/plain/notes"), { recursive: true });
  expect(await run(inspect(office, "plain", true))).toEqual({ kind: "other", problem: "is not a Git checkout of its own" });
  expect(await run(inspect(office, "absent", false))).toEqual({ kind: "missing" });
  expect(await run(syncCheckout(office, { name: "plain", description: "Plain", url }, () => {}, false))).toEqual({ ok: false, reason: "repos/plain/ is not a Git checkout of its own; not fetched, and left as it is" });
});

test("credentials in any URL of a line are hidden; the rest of the line stays", () => {
  expect(redactUrl("fatal: unable to access 'https://user:t0ken@example.invalid/x.git/': Could not resolve host")).toBe("fatal: unable to access 'https://***@example.invalid/x.git/': Could not resolve host");
  expect(redactUrl("has origin ssh://git@example.invalid/a.git, not the declared https://ghp_abc@example.invalid/a.git")).toBe("has origin ssh://***@example.invalid/a.git, not the declared https://***@example.invalid/a.git");
  expect(redactUrl("fetched from https://example.invalid/a.git and /srv/b.git")).toBe("fetched from https://example.invalid/a.git and /srv/b.git");
  expect(redactUrl("https://demo:pass@word@example.invalid?next=demo@example.invalid")).toBe("https://***@example.invalid?next=demo@example.invalid");
});
