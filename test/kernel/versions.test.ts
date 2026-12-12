import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";

import { publicationLease } from "../../src/checkout-lease.ts";
import type { Lock, LockedTool } from "../../src/lock-schema.ts";
import { OfficeError } from "../../src/office.ts";
import { defaultPins, editLock as editLockEffect, readLock as readLockEffect, readLockSection as readLockSectionEffect, writeLock as writeLockEffect } from "../../src/versions.ts";
import type { Sections } from "../../src/versions.ts";
import { expectOfficeError, failureOf, run } from "../support/effect.ts";
import { holdLease } from "../support/lease.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "office-versions-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const readLock = (at: string) => run(readLockEffect(at));
const readLockSection = <Key extends keyof Sections>(at: string, key: Key) => run(readLockSectionEffect(at, key));
const writeLock = (at: string, lock: Lock) => run(writeLockEffect(at, lock));
const editLock = (at: string, edit: (sections: Sections) => void) => run(editLockEffect(at, edit));

const bun = { version: "1.2.3", policy: `sha256:${"a".repeat(64)}` };
const pins = { ...defaultPins, mise: { ...defaultPins.mise, policy: `sha256:${"b".repeat(64)}` } };

test("runtime and tool writers preserve each other's pins and policies and remove an empty lock", async () => {
  const lock = join(dir, "office.lock");
  const text = () => readFileSync(lock, "utf8");
  const tools = new Map<string, LockedTool>([["core:node", { version: "22.0" }], ["core:bun", bun]]);

  await editLock(dir, sections => { sections.tools = tools; });
  expect(await readLock(dir)).toBeUndefined();
  const toolsOnly = text();
  expect(toolsOnly.indexOf("core:bun")).toBeLessThan(toolsOnly.indexOf("core:node"));

  await writeLock(dir, pins);
  expect(await readLockSection(dir, "tools")).toEqual(tools);
  const both = text();
  writeFileSync(lock, `# keep on no-op\n${both}`);
  await editLock(dir, () => {});
  expect(text()).toBe(`# keep on no-op\n${both}`);

  await editLock(dir, sections => { sections.tools.clear(); });
  expect(await readLock(dir)).toEqual(pins);
  expect(await readLockSection(dir, "tools")).toEqual(new Map());
  expect(both).toBe(`${text()}\n${toolsOnly}`);
  await editLock(dir, sections => { sections.runtime = undefined; });
  expect(existsSync(lock)).toBe(false);
});

test("sections read independently, but only a replacement may edit an unreadable section", async () => {
  const lock = join(dir, "office.lock");
  const runtimeFix = "office.lock is not valid (run office pin to rewrite it)";
  const toolsFix = "office.lock is not valid (restore it from Git, or remove its tools: section and run office bump)";
  let edited = false;
  const edit = () => editLockEffect(dir, () => { edited = true; });

  await writeLock(dir, pins);
  await editLock(dir, sections => { sections.tools.set("core:bun", bun); });
  const valid = readFileSync(lock, "utf8");
  writeFileSync(lock, valid.replace(pins.mise.policy, "bad"));
  expectOfficeError(await failureOf(readLockEffect(dir)), runtimeFix);
  expect(await readLockSection(dir, "tools")).toEqual(new Map([["core:bun", bun]]));
  expectOfficeError(await failureOf(edit()), runtimeFix);
  await writeLock(dir, pins);
  expect(readFileSync(lock, "utf8")).toBe(valid);

  writeFileSync(lock, valid.replace(bun.policy, "bad"));
  expect(await readLock(dir)).toEqual(pins);
  expectOfficeError(await failureOf(writeLockEffect(dir, defaultPins)), toolsFix);
  expectOfficeError(await failureOf(edit()), toolsFix);
  expect(edited).toBe(false);
});

test("the retired packages section fails every read and blocks even whole-section replacements", async () => {
  const lock = join(dir, "office.lock");
  let edited = false;
  await writeLock(dir, pins);
  const text = `${readFileSync(lock, "utf8")}\npackages: {}\n`;
  writeFileSync(lock, text);
  const unknown = "office.lock has a top-level key office doesn't know: packages";

  expectOfficeError(await failureOf(readLockEffect(dir)), unknown);
  expectOfficeError(await failureOf(readLockSectionEffect(dir, "tools")), unknown);
  expectOfficeError(await failureOf(writeLockEffect(dir, defaultPins)), unknown);
  expectOfficeError(await failureOf(editLockEffect(dir, () => { edited = true; }, { replacing: "tools" })), unknown);
  expect(edited).toBe(false);
  expect(readFileSync(lock, "utf8")).toBe(text);
});

test("office.lock writers hold the publication lease, so a busy lease changes nothing and runs no edit", async () => {
  const busy = "another office command is changing packages or office.lock; retry when it finishes";
  let edited = false;

  await writeLock(dir, defaultPins);
  const lock = readFileSync(join(dir, "office.lock"), "utf8");

  {
    await using _lease = await holdLease(dir, publicationLease);

    expectOfficeError(await failureOf(writeLockEffect(dir, { ...defaultPins, mise: { ...defaultPins.mise, version: "2026.12.1" } })), busy);
    expectOfficeError(await failureOf(editLockEffect(dir, () => {
      edited = true;
    })), busy);
    expect(readFileSync(join(dir, "office.lock"), "utf8")).toBe(lock);
    expect(edited).toBe(false);
  }

  // Released with its scope, whatever the edit's outcome: a refused edit and a failed one free it.
  expectOfficeError(await failureOf(editLockEffect(dir, () => Effect.fail(new OfficeError({ message: "the edit failed" })))), "the edit failed");
  await editLock(dir, (sections) => {
    sections.runtime = { ...defaultPins, mise: { ...defaultPins.mise, version: "2026.12.1" } };
  });
  expect(await readLock(dir)).toMatchObject({ mise: { version: "2026.12.1" } });
});
