import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Result } from "effect";

import { git } from "../../../support/git.ts";
import { changeText, isFailure } from "../../../../src/lib/change.ts";
import { packageLockProblems, publishPackages } from "../../../../src/loader/publication/publish.ts";
import type { LockedPackage } from "../../../../src/lock-schema.ts";
import { editLock, readLockSection } from "../../../../src/versions.ts";
import { definitionText, writePackage } from "../../../support/test-package.ts";
import { syncLines as sync } from "../../../support/sync.fixture.ts";
import { run } from "../../../support/effect.ts";
import { holdLease } from "../../../support/lease.ts";
import { readOffice } from "../../../support/office.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "office-operation-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function repository() {
  const repo = join(dir, "upstream");

  git(["init", "-qb", "main", repo]);

  return repo;
}

function commit(repo: string) {
  git(["add", "--all"], repo);
  git(["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "package revision"], repo);

  return git(["rev-parse", "HEAD"], repo);
}

function select(...packages: Array<{ name: string; repo: string; path: string; ref: string }>) {
  const entries = packages.map(entry => `  - ${JSON.stringify(entry)}\n`).join("");

  writeFileSync(join(dir, "office.yaml"), `name: test\nopencode: { mode: host, url: http://127.0.0.1:49374 }\n${entries ? `packages:\n${entries}` : ""}`);
}

function setPackages(entries: Record<string, LockedPackage>) {
  return run(editLock(dir, (sections) => {
    sections.packages = new Map(Object.entries(entries));
  }));
}

const lockEntries = async () => Object.fromEntries(await run(readLockSection(dir, "packages")));
const active = () => lstatSync(join(dir, ".office/packages/office")).ino;

async function publish() {
  const result = await run(publishPackages(await readOffice(dir), false));

  expect(result.published, result.lines.map(changeText).join("\n")).toBe(true);
  expect(result.lines.filter(isFailure)).toEqual([]);
}

const firstDefinition = definitionText("{}", "// first");
const secondDefinition = definitionText("{}", "// second");

/** A repository whose package notes has two commits, with `first` and `second` its definitions; the office selects it on main. */
function movedRef() {
  const repo = repository();
  const file = join(repo, "pkg/office.ts");

  writePackage(file, firstDefinition, { name: "notes" });
  const first = commit(repo);
  writePackage(file, secondDefinition, { name: "notes" });
  const second = commit(repo);
  const source = { repo, path: "pkg", ref: "main" };

  select({ name: "notes", ...source });

  return { first, second, source, copy: join(dir, ".office/packages/notes") };
}

/** Publishes with each stale lock entry for notes in turn and expects the staged commit to replace it. */
async function replacesStale({ second, source, copy, first }: ReturnType<typeof movedRef>, stales: Array<Partial<LockedPackage>>) {
  for (const stale of stales) {
    rmSync(copy, { recursive: true, force: true });
    await setPackages({ notes: { ...source, ...stale, commit: first } });
    await publish();
    expect(readFileSync(join(copy, "office.ts"), "utf8")).toBe(secondDefinition);
    expect(await lockEntries()).toEqual({ notes: { ...source, commit: second } });
  }
}

test("publication uses a matching lock over a moved ref, and replaces a lock entry of another ref with the staged commit", async () => {
  const moved = movedRef();
  const { first, source, copy } = moved;

  await setPackages({ notes: { ...source, commit: first }, gone: { ...source, commit: first } });
  await publish();

  expect(readFileSync(join(copy, "office.ts"), "utf8")).toBe(firstDefinition);
  expect(await lockEntries()).toEqual({ notes: { ...source, commit: first } });
  await replacesStale(moved, [{ ref: "other" }]);
});

test("publication replaces lock entries of another path or repository, or of a commit its full-SHA ref contradicts, with the staged commit", async () => {
  const moved = movedRef();
  const { first, second, source } = moved;

  await replacesStale(moved, [{ path: "old-path" }, { repo: join(dir, "old-repo") }]);

  // A hand-edited lock can name a commit that contradicts its own full-SHA ref.
  const pinned = { ...source, ref: second };

  select({ name: "notes", ...pinned });
  await setPackages({ notes: { ...pinned, commit: first } });
  await publish();
  expect(await lockEntries()).toEqual({ notes: { ...pinned, commit: second } });
});

test("publication adopts a matching copy offline, preserves a failed package's lock and drops deselected entries", async () => {
  const repo = repository();

  writePackage(join(repo, "pkg/office.ts"), definitionText("{}"), { name: "notes" });
  const revision = commit(repo);
  const source = { repo, path: "pkg", ref: "main" };
  const notes = { ...source, commit: revision };

  select({ name: "notes", ...source });
  await publish();
  renameSync(repo, `${repo}-offline`);
  await setPackages({});
  await publish();
  expect(await lockEntries()).toEqual({ notes });

  select({ name: "notes", ...source, ref: "next" });
  const partial = await run(publishPackages(await readOffice(dir), false));

  expect(partial).toMatchObject({ published: true, lines: expect.arrayContaining([expect.objectContaining({ failure: expect.stringContaining("FAILED .office/packages/notes") })]) });
  expect(await lockEntries()).toEqual({ notes });
  expect(readFileSync(join(dir, ".office/packages/notes/office.ts"), "utf8")).toBe(definitionText("{}"));

  select();
  await publish();
  expect(await lockEntries()).toEqual({});
  expect(existsSync(join(dir, "office.lock"))).toBe(false);
});

test("a rejected candidate holds back a consumer whose published copy depended on the provider", async () => {
  const repo = repository();
  const names = ["consumer", "provider", "peer"];

  for (const name of names) {
    writePackage(join(repo, name, "office.ts"), definitionText("{}"), { dependencies: name === "consumer" ? ["provider"] : [] });
  }
  commit(repo);
  select(...names.map(name => ({ name, repo, path: name, ref: "main" })));
  await publish();

  const previous = active();
  const locked = await lockEntries();
  const update = async (revision: string) => run(publishPackages(await readOffice(dir), false, { yaml: Result.succeed, apply: false, names, commits: new Map(names.map(name => [name, revision])) }));

  writePackage(join(repo, "consumer/office.ts"), definitionText("{}"));
  writePackage(join(repo, "provider/office.ts"), definitionText('{ setup: () => Effect.fail(new PackageError({ message: "rejected provider" })) }'));
  const rejected = await update(commit(repo));

  expect(rejected).toMatchObject({ published: false });
  expect(rejected.lines.map(changeText).join("\n")).toContain("rejected provider");
  expect(rejected.rejected?.sort()).toEqual(["consumer", "provider"]);
  expect(active()).toBe(previous);
  expect(await lockEntries()).toEqual(locked);

  writePackage(join(repo, "provider/office.ts"), definitionText("{}"));
  writePackage(join(repo, "consumer/office.ts"), definitionText('{ setup: () => Effect.fail(new PackageError({ message: "rejected consumer" })) }'));
  const reverse = await update(commit(repo));

  expect(reverse).toMatchObject({ published: false });
  expect(reverse.lines.map(changeText).join("\n")).toContain("rejected consumer");
  expect(reverse.rejected?.sort()).toEqual(["consumer", "provider"]);
  expect(active()).toBe(previous);

  writeFileSync(join(repo, "peer/package.json"), "{");
  expect((await update(commit(repo))).rejected).toEqual(names);
  expect(active()).toBe(previous);
});

test("a selected optional provider couples an update even if the provider has no copy", async () => {
  const repo = repository();

  writePackage(join(repo, "consumer/office.ts"), definitionText("{}"));
  writeFileSync(join(repo, "consumer/integration.ts"), "");
  writeFileSync(join(repo, "consumer/package.json"), JSON.stringify({ name: "@office/consumer", office: { definition: "./office.ts", integrations: { "@office/provider": "./integration.ts" } } }));
  writePackage(join(repo, "peer/office.ts"), definitionText("{}"));
  commit(repo);
  const consumer = { name: "consumer", repo, path: "consumer", ref: "main" };
  const provider = { name: "provider", repo: join(dir, "no-repository"), path: "provider", ref: "main" };
  const peer = { name: "peer", repo, path: "peer", ref: "main" };

  select(consumer, provider);
  const rejected = await run(publishPackages(await readOffice(dir), false, { yaml: Result.succeed, apply: false, names: ["consumer", "provider"] }));

  expect(rejected.published).toBe(false);
  expect(rejected.rejected?.sort()).toEqual(["consumer", "provider"]);
  expect(existsSync(join(dir, ".office/selection.json"))).toBe(false);

  select(consumer, peer);
  writeFileSync(join(repo, "consumer/office.ts"), definitionText('{ setup: () => Effect.fail(new PackageError({ message: "rejected consumer" })) }'));
  commit(repo);
  const independent = await run(publishPackages(await readOffice(dir), false, { yaml: Result.succeed, apply: false, names: ["consumer", "peer"] }));

  expect(independent.published).toBe(false);
  expect(independent.lines.map(changeText).join("\n")).toContain("rejected consumer");
  expect(independent.rejected).toEqual(["consumer"]);
});

test("check reports a Git package's missing or mismatched office.lock entry, a copy installed at another commit and an entry for a package no longer selected, naming office sync", async () => {
  const repo = "https://example.com/acme/packages.git";
  const [locked, installed] = ["a".repeat(40), "b".repeat(40)];
  const copy = join(dir, ".office/packages/notes");

  writeFileSync(join(dir, "office.yaml"), `name: t\nopencode: { mode: host, url: http://127.0.0.1:49374 }\npackages:\n  - { name: notes, repo: ${repo}, path: notes, ref: v2 }\n`);
  mkdirSync(copy, { recursive: true });
  writeFileSync(join(copy, ".source.json"), JSON.stringify({ repo, path: "notes", ref: "v2", commit: installed, files: {} }));

  const office = await readOffice(dir);

  expect(await run(packageLockProblems(office))).toEqual(["office.lock has no entry for package notes (office sync locks its commit)"]);

  await setPackages({ notes: { repo, path: "notes", ref: "v1", commit: locked } });
  expect(await run(packageLockProblems(office))).toEqual(["office.lock doesn't match office.yaml for package notes: ref (v1, office.yaml v2) (office sync resolves it again and rewrites the entry)"]);

  await setPackages({ notes: { repo, path: "notes", ref: "v2", commit: locked } });
  expect(await run(packageLockProblems(office))).toEqual([`package notes is installed at ${installed.slice(0, 12)}, but office.lock locks ${locked.slice(0, 12)} (office sync installs the locked commit)`]);

  await setPackages({ notes: { repo, path: "notes", ref: "v2", commit: installed } });
  expect(await run(packageLockProblems(office))).toEqual([]);

  // An entry for a package office.yaml no longer selects, such as one removed by hand.
  await setPackages({ notes: { repo, path: "notes", ref: "v2", commit: installed }, constructor: { repo, path: "gone", ref: "v1", commit: locked } });
  expect(await run(packageLockProblems(office))).toEqual(["office.lock locks package constructor, which office.yaml no longer selects from a Git repository (office sync removes the entry)"]);

  // Ownership conflicts, a local folder and a Git entry with built-in names, don't hide unrelated drift
  // or make the conflicting Git entry's lock entry look deselected.
  mkdirSync(join(dir, "packages/references"), { recursive: true });
  writeFileSync(join(dir, "office.yaml"), `name: t\nopencode: { mode: host, url: http://127.0.0.1:49374 }\npackages:\n  - { name: notes, repo: ${repo}, path: notes, ref: v2 }\n  - { name: browser, repo: ${repo}, path: browser, ref: v1 }\n`);
  await setPackages({ notes: { repo, path: "notes", ref: "v2", commit: locked }, browser: { repo, path: "browser", ref: "v1", commit: locked } });
  expect(await run(packageLockProblems(await readOffice(dir)))).toEqual([`package notes is installed at ${installed.slice(0, 12)}, but office.lock locks ${locked.slice(0, 12)} (office sync installs the locked commit)`]);
});

test("a package application lock that can't be opened or is held fails the sync by name, publishing nothing", async () => {
  select();
  const file = join(dir, ".office/resolved/checkout-leases/.package-application.lock");

  // Held by another sync: here, this process's own descriptor.
  {
    await using _held = await holdLease(dir, ".package-application");

    expect(await sync(await readOffice(dir), { scope: "packages" })).toEqual([expect.stringMatching(/^FAILED cannot take the package application lock: another office sync or package update holds \.office\/resolved\/checkout-leases\/\.package-application\.lock; retry once it finishes/)]);
  }

  // A link where the lock file goes is never followed.
  rmSync(file);
  symlinkSync(join(dir, "elsewhere"), file);
  expect(await sync(await readOffice(dir), { scope: "packages" })).toEqual([expect.stringMatching(/^FAILED cannot take the package application lock: ELOOP/)]);
  expect(existsSync(join(dir, ".office/selection.json"))).toBe(false);
});
