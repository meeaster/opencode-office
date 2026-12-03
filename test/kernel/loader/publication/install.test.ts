import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Deferred, Effect, Fiber, FileSystem } from "effect";
import { checkoutLease, publicationLease } from "../../../../src/checkout-lease.ts";
import { installPackages } from "../../../../src/loader/publication/install.ts";
import { defaultPins, editLock, publicationBusy, readLock, readLockSection, readLockText, writeLock } from "../../../../src/versions.ts";
import { failureOf, run } from "../../../support/effect.ts";
import { holdLease } from "../../../support/lease.ts";

let dir: string;
const original = "name: test\n";
const updated = "name: test\n# updated\n";
const packages = new Map([["notes", { repo: "https://example.com/packages.git", path: "notes", ref: "v1", commit: "a".repeat(40) }]]);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "office-install-"));
  writeFileSync(join(dir, "office.yaml"), original);
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function stage() {
  const folder = join(dir, ".office/tmp/stage");

  for (const path of ["packages/notes", "installed-links/node_modules/@office", "withdrawals"]) {
    mkdirSync(join(folder, path), { recursive: true });
  }

  for (const file of ["selection.json", "unavailable.json"]) {
    writeFileSync(join(folder, file), "[]");
  }
  writeFileSync(join(folder, "packages/notes/edition"), "incoming");

  return { dir, folder, original, lock: await run(readLockText(dir)) };
}

test("install replaces package folders and merges only the packages lock section", async () => {
  const installed = join(dir, ".office/packages");
  mkdirSync(join(installed, "notes"), { recursive: true });
  mkdirSync(join(installed, "retired"), { recursive: true });
  mkdirSync(join(installed, "unknown"), { recursive: true });
  writeFileSync(join(installed, "notes/edition"), "old");
  writeFileSync(join(installed, "retired/.source.json"), JSON.stringify({ office: "old", commit: "old", files: {} }));
  writeFileSync(join(installed, "unknown/edition"), "owner");
  const candidate = await stage();

  await run(writeLock(dir, defaultPins));
  await run(editLock(dir, lock => { lock.tools.set("core:node", { version: "26.13.1" }); }));
  await run(installPackages(candidate, updated, packages, tools => new Map([...tools, ["core:bun", { version: "1.4.5" }]])));

  expect(readFileSync(join(installed, "notes/edition"), "utf8")).toBe("incoming");
  expect(existsSync(join(installed, "retired"))).toBe(false);
  expect(readFileSync(join(installed, "unknown/edition"), "utf8")).toBe("owner");
  expect(await run(readLock(dir))).toEqual(defaultPins);
  expect(await run(readLockSection(dir, "packages"))).toEqual(packages);
  expect(await run(readLockSection(dir, "tools"))).toEqual(new Map([
    ["core:bun", { version: "1.4.5" }],
    ["core:node", { version: "26.13.1" }],
  ]));
  expect(readFileSync(join(dir, "office.yaml"), "utf8")).toBe(updated);
});

test("an install interrupted once it starts moving folders finishes moving them first", async () => {
  const installed = join(dir, ".office/packages");
  mkdirSync(join(installed, "notes"), { recursive: true });
  writeFileSync(join(installed, "notes/edition"), "old");
  const candidate = await stage();

  await run(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const moving = yield* Deferred.make<void>();
    const gate = yield* Deferred.make<void>();

    // The first move waits for the gate, so the interruption arrives while it is held.
    const held: FileSystem.FileSystem["rename"] = (from, to) => Deferred.succeed(moving, undefined).pipe(
      Effect.andThen(Deferred.await(gate)),
      Effect.andThen(fs.rename(from, to)),
    );

    const fiber = yield* installPackages(candidate, updated, packages).pipe(Effect.provideService(FileSystem.FileSystem, { ...fs, rename: held }), Effect.forkChild);

    yield* Deferred.await(moving);
    const interrupted = yield* Fiber.interrupt(fiber).pipe(Effect.forkChild);

    yield* Deferred.succeed(gate, undefined);
    yield* Fiber.join(interrupted);
  }));

  expect(readFileSync(join(installed, "notes/edition"), "utf8")).toBe("incoming");
  expect(readFileSync(join(dir, ".office/selection.json"), "utf8")).toBe("[]");
  expect(readFileSync(join(dir, "office.yaml"), "utf8")).toBe(updated);
  expect(await run(readLockSection(dir, "packages"))).toEqual(packages);
});

test("install refuses independently changed config and lock entries, before moving any folders", async () => {
  const candidate = await stage();
  const installed = join(dir, ".office/packages");

  writeFileSync(join(dir, "office.yaml"), updated);
  expect(await failureOf(installPackages(candidate, original, packages))).toMatchObject({ _tag: "OfficeError", message: expect.stringContaining("package publication superseded") });
  expect(existsSync(installed)).toBe(false);

  writeFileSync(join(dir, "office.yaml"), original);
  await run(editLock(dir, lock => { lock.packages = packages; }));
  expect(await failureOf(installPackages(candidate, updated, new Map()))).toMatchObject({ _tag: "OfficeError", message: expect.stringContaining("package publication superseded") });
  expect(existsSync(installed)).toBe(false);
  expect(await run(readLockSection(dir, "packages"))).toEqual(packages);
});

test("install checks destination types and unknown lock keys before moving any folders", async () => {
  const candidate = await stage();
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
  const candidate = await stage();

  {
    await using _held = await holdLease(dir, publicationLease);

    expect(await failureOf(installPackages(candidate, updated, packages))).toMatchObject({ _tag: "OfficeError", message: `${publicationBusy} (the filesystem must support flock)` });
  }

  writeFileSync(join(dir, "office.yaml"), updated);
  expect(await failureOf(installPackages(candidate, original, packages))).toMatchObject({ _tag: "OfficeError", message: expect.stringContaining("package publication superseded") });

  expect(await run(Effect.scoped(checkoutLease(dir, publicationLease, publicationBusy)))).toMatchObject({ fd: expect.any(Number) });
});
