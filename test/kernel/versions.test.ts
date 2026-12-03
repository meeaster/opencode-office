import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";

import { publicationLease } from "../../src/checkout-lease.ts";
import type { Lock } from "../../src/lock-schema.ts";
import { OfficeError } from "../../src/office.ts";
import * as versions from "../../src/versions.ts";
import { defaultPins } from "../../src/versions.ts";
import type { Sections } from "../../src/versions.ts";
import { failureOf, run } from "../support/effect.ts";
import { holdLease } from "../support/lease.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "office-versions-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const notes = { repo: "https://example.com/acme/office-packages.git", path: "notes", ref: "v1.2.0", commit: "0123456789abcdef0123456789abcdef01234567" };
const agenda = { repo: "https://example.com/acme/agenda.git", path: "pkg", ref: "1.0", commit: "1".repeat(40) };

const readLock = (at: string) => run(versions.readLock(at));
const readLockSection = <Key extends keyof Sections>(at: string, key: Key) => run(versions.readLockSection(at, key));
const writeLock = (at: string, lock: Lock) => run(versions.writeLock(at, lock));
const editLock = (at: string, edit: (sections: Sections) => void) => run(versions.editLock(at, edit));
/** office.lock's failure: the OfficeError naming `message`. */
const refused = (message: string) => ({ _tag: "OfficeError", message: expect.stringContaining(message) });

/** Sets office.lock's `packages:` section, as a publication does. */
function setPackages(entries: Record<string, typeof notes>) {
  return editLock(dir, (sections) => {
    sections.packages = new Map(Object.entries(entries));
  });
}

test("office.lock reads with runtime pins only (round-tripping sfw's platform digests), Git packages only, or both, and rejects a short commit", async () => {
  await writeLock(dir, defaultPins);
  expect(await readLockSection(dir, "packages")).toEqual(new Map());

  rmSync(join(dir, "office.lock"));
  await setPackages({ notes });
  expect(await readLock(dir)).toBeUndefined();
  expect(await readLockSection(dir, "packages")).toEqual(new Map([["notes", notes]]));

  await writeLock(dir, defaultPins);
  expect(await readLock(dir)).toEqual(defaultPins);
  expect(await readLockSection(dir, "packages")).toEqual(new Map([["notes", notes]]));

  writeFileSync(join(dir, "office.lock"), readFileSync(join(dir, "office.lock"), "utf8").replace(notes.commit, "abcdef0"));
  expect(await failureOf(versions.readLockSection(dir, "packages"))).toMatchObject({ _tag: "OfficeError", message: "office.lock is not valid (restore it from Git, or remove its packages: section for office sync to rewrite):\n  packages.notes.commit: must be a full 40-character commit SHA" });
});

test("each writer of office.lock leaves the other sections byte-identical, sorted by key, and an unchanged edit leaves the file alone", async () => {
  const lock = join(dir, "office.lock");
  const text = () => readFileSync(lock, "utf8");
  const part = (from: string) => text().slice(text().indexOf(from));

  const writers = {
    runtime: () => writeLock(dir, { ...defaultPins, mise: { ...defaultPins.mise, version: "2026.12.1" } }),
    packages: () => setPackages({ notes: { ...notes, ref: "v1.3.0" } }),
  };

  await writeLock(dir, defaultPins);
  await setPackages({ notes, agenda });

  // Packages sorted by name, a ref that reads as a number stays a string.
  expect(part("packages:").indexOf("agenda:")).toBeLessThan(part("packages:").indexOf("notes:"));
  expect((await readLockSection(dir, "packages")).get("agenda")?.ref).toBe("1.0");

  const sections = () => {
    const [runtime, packages] = text().split("\n\n");

    return { runtime, packages };
  };

  for (const key of ["runtime", "packages"] as const) {
    const before = sections();

    await writers[key]();
    const after = sections();

    expect(after).toEqual({ ...before, [key]: after[key] });
    expect(after[key]).not.toBe(before[key]);
  }

  const settled = text();

  await editLock(dir, () => {});
  expect(text()).toBe(settled);

  // No packages drops the section, and a lock with no section goes.
  await setPackages({});
  expect(text()).not.toContain("packages:");
  rmSync(lock);
  await setPackages({ notes });
  await setPackages({});
  expect(existsSync(lock)).toBe(false);
});

test("each section of office.lock reads on its own, and a writer refuses, before its edit runs, to rewrite a section it can't read", async () => {
  const lock = join(dir, "office.lock");
  const packagesFix = "office.lock is not valid (restore it from Git, or remove its packages: section for office sync to rewrite)";

  await writeLock(dir, defaultPins);
  await setPackages({ notes });
  const valid = readFileSync(lock, "utf8");
  let edited = false;

  const edit = () => versions.editLock(dir, () => {
    edited = true;
  });

  // A bad runtime section: the others still read, office pin rewrites it, and other writers refuse.
  writeFileSync(lock, valid.replace(`  version: ${defaultPins.mise.version}`, "  version: latest"));
  expect(await failureOf(versions.readLock(dir))).toMatchObject(refused("office.lock is not valid (run office pin to rewrite it)"));
  expect(await readLockSection(dir, "packages")).toEqual(new Map([["notes", notes]]));
  expect(await failureOf(edit())).toMatchObject(refused("office.lock is not valid (run office pin to rewrite it)"));
  await writeLock(dir, defaultPins);
  expect(readFileSync(lock, "utf8")).toBe(valid);

  // A bad packages: section: the runtime pins still read, and office pin refuses rather than drop the section.
  writeFileSync(lock, valid.replace(notes.commit, "abcdef0"));
  expect(await readLock(dir)).toEqual(defaultPins);
  expect(await failureOf(versions.writeLock(dir, defaultPins))).toMatchObject(refused(packagesFix));
  expect(await failureOf(edit())).toMatchObject(refused(packagesFix));
  expect(edited).toBe(false);
});

test("a top-level key office.lock doesn't know fails every read naming it, and no writer, office pin's included, rewrites the file", async () => {
  const lock = join(dir, "office.lock");
  let edited = false;

  // Runtime pins and no packages: section, as an office that has never locked a Git package.
  await writeLock(dir, defaultPins);
  writeFileSync(lock, `${readFileSync(lock, "utf8")}\nextra:\n  kept: true\n`);
  const text = readFileSync(lock, "utf8");
  const unknown = refused("office.lock has a top-level key office doesn't know: extra");

  expect(await failureOf(versions.readLock(dir))).toMatchObject(unknown);

  expect(await failureOf(versions.readLockSection(dir, "packages"))).toMatchObject(unknown);

  expect(await failureOf(versions.writeLock(dir, defaultPins))).toMatchObject(unknown);
  expect(await failureOf(versions.editLock(dir, () => { edited = true; }, { replacing: "packages" }))).toMatchObject(unknown);
  expect(edited).toBe(false);
  expect(readFileSync(lock, "utf8")).toBe(text);

  // An earlier release's Claude Code and Codex pins are such keys: tools pins neither any more.
  writeFileSync(lock, text.replace("\nextra:\n  kept: true\n", `claude:\n  version: 2.1.322\n  digest: sha256:${"a".repeat(64)}\ncodex:\n  version: 0.170.0\n  digest: sha256:${"b".repeat(64)}\n`));
  expect(await failureOf(versions.readLock(dir))).toMatchObject(refused("office.lock has a top-level key office doesn't know: claude, codex"));
});

test("a package named like an Object property round-trips through office.lock", async () => {
  await setPackages({ constructor: notes, prototype: agenda });

  expect([...(await readLockSection(dir, "packages")).keys()]).toEqual(["constructor", "prototype"]);
});

test("office.lock writers hold the publication lease, so a busy lease changes nothing and runs no edit", async () => {
  const busy = refused("another office command is changing packages or office.lock; retry when it finishes");
  let edited = false;

  await writeLock(dir, defaultPins);
  const lock = readFileSync(join(dir, "office.lock"), "utf8");

  {
    await using _lease = await holdLease(dir, publicationLease);

    expect(await failureOf(versions.writeLock(dir, { ...defaultPins, mise: { ...defaultPins.mise, version: "2026.12.1" } }))).toMatchObject(busy);
    expect(await failureOf(versions.editLock(dir, () => {
      edited = true;
    }))).toMatchObject(busy);
    expect(readFileSync(join(dir, "office.lock"), "utf8")).toBe(lock);
    expect(edited).toBe(false);
  }

  // Released with its scope, whatever the edit's outcome: a refused edit and a failed one free it.
  expect(await failureOf(versions.editLock(dir, () => Effect.fail(new OfficeError({ message: "the edit failed" }))))).toMatchObject(refused("the edit failed"));
  await editLock(dir, (sections) => {
    sections.runtime = { ...defaultPins, mise: { ...defaultPins.mise, version: "2026.12.1" } };
  });
  expect(await readLock(dir)).toMatchObject({ mise: { version: "2026.12.1" } });
});
