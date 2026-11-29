import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openCheckoutLease, publicationLease } from "../../../../src/checkout-lease.ts";
import { installPackages } from "../../../../src/loader/publication/install.ts";
import { defaultPins, editLock, publicationBusy, readLock, readLockSection, readLockText, writeLock } from "../../../../src/versions.ts";
import { failureOf, run } from "../../../support/effect.ts";

let dir: string;
const original = "name: test\n";
const updated = "name: test\n# updated\n";
const packages = new Map([["notes", { repo: "https://example.com/packages.git", path: "notes", ref: "v1", commit: "a".repeat(40) }]]);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "office-install-"));
  writeFileSync(join(dir, "office.yaml"), original);
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function stage() {
  const folder = join(dir, ".office/tmp/stage");

  for (const path of ["packages/notes", "installed-links/node_modules/@office", "withdrawals"]) mkdirSync(join(folder, path), { recursive: true });

  for (const file of ["selection.json", "unavailable.json"]) writeFileSync(join(folder, file), "[]");
  writeFileSync(join(folder, "packages/notes/edition"), "incoming");

  return { dir, folder, original, lock: readLockText(dir) };
}

test("install replaces package folders and merges only the packages lock section", async () => {
  const installed = join(dir, ".office/packages");
  mkdirSync(join(installed, "notes"), { recursive: true });
  mkdirSync(join(installed, "retired"), { recursive: true });
  mkdirSync(join(installed, "unknown"), { recursive: true });
  writeFileSync(join(installed, "notes/edition"), "old");
  writeFileSync(join(installed, "retired/.source.json"), JSON.stringify({ office: "old", commit: "old", files: {} }));
  writeFileSync(join(installed, "unknown/edition"), "owner");
  const candidate = stage();

  writeLock(dir, defaultPins);
  editLock(dir, lock => { lock.tools.set("core:node", { version: "26.13.1" }); });
  await run(installPackages(candidate, updated, packages, tools => new Map([...tools, ["core:bun", { version: "1.4.5" }]])));

  expect(readFileSync(join(installed, "notes/edition"), "utf8")).toBe("incoming");
  expect(existsSync(join(installed, "retired"))).toBe(false);
  expect(readFileSync(join(installed, "unknown/edition"), "utf8")).toBe("owner");
  expect(readLock(dir)).toEqual(defaultPins);
  expect(readLockSection(dir, "packages")).toEqual(packages);
  expect(readLockSection(dir, "tools")).toEqual(new Map([
    ["core:bun", { version: "1.4.5" }],
    ["core:node", { version: "26.13.1" }],
  ]));
  expect(readFileSync(join(dir, "office.yaml"), "utf8")).toBe(updated);
});

test("install refuses independently changed config and lock entries, before moving any folders", async () => {
  const candidate = stage();
  const installed = join(dir, ".office/packages");

  writeFileSync(join(dir, "office.yaml"), updated);
  expect(await failureOf(installPackages(candidate, original, packages))).toMatchObject({ _tag: "OfficeError", message: expect.stringContaining("package publication superseded") });
  expect(existsSync(installed)).toBe(false);

  writeFileSync(join(dir, "office.yaml"), original);
  editLock(dir, lock => { lock.packages = packages; });
  expect(await failureOf(installPackages(candidate, updated, new Map()))).toMatchObject({ _tag: "OfficeError", message: expect.stringContaining("package publication superseded") });
  expect(existsSync(installed)).toBe(false);
  expect(readLockSection(dir, "packages")).toEqual(packages);
});

test("install checks destination types and unknown lock keys before moving any folders", async () => {
  const candidate = stage();
  const installed = join(dir, ".office/packages");

  symlinkSync(candidate.folder, installed);
  expect(await failureOf(installPackages(candidate, updated, packages))).toMatchObject({ _tag: "OfficeError", message: expect.stringContaining(`cannot use ${installed}: expected a real folder`) });
  rmSync(installed);

  writeFileSync(join(dir, "office.lock"), "extra: true\n");
  expect(await failureOf(installPackages(candidate, updated, packages))).toMatchObject({ _tag: "OfficeError", message: expect.stringContaining("office.lock has a top-level key office doesn't know: extra") });
  expect(existsSync(installed)).toBe(false);
  expect(readFileSync(join(dir, "office.yaml"), "utf8")).toBe(original);
});

test("install holds the publication lease only while it runs, refused or not", async () => {
  const candidate = stage();

  {
    using held = openCheckoutLease(dir, publicationLease);

    held.acquire(publicationBusy);
    expect(await failureOf(installPackages(candidate, updated, packages))).toMatchObject({ _tag: "OfficeError", message: `${publicationBusy} (the filesystem must support flock)` });
  }

  writeFileSync(join(dir, "office.yaml"), updated);
  expect(await failureOf(installPackages(candidate, original, packages))).toMatchObject({ _tag: "OfficeError", message: expect.stringContaining("package publication superseded") });

  using after = openCheckoutLease(dir, publicationLease);

  expect(() => after.acquire(publicationBusy)).not.toThrow();
});
