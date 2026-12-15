import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";

import { capturingLog, expectOfficeError, failureOf, run } from "../../../test/support/effect.ts";
import { unitDir } from "../../../test/support/machine-folders.ts";
import { fakeUserSystemd } from "../../../test/support/user-systemd.ts";
import { readMachine, writeMachine } from "../../features/machine/record.ts";
import { savePrivate } from "../records.ts";
import { sha256 } from "../../lib/hash.ts";
import { readTimers, recordTimers } from "../../features/recovery/native.ts";
import { release, removeRecordedUnits, removeTimers, stopServer } from "../../commands/launcher/units.ts";

test("native timer removal needs unchanged paired files and matching manager ownership", async () => {
  const dir = mkdtempSync(join(tmpdir(), "timers-"));
  const manager = fakeUserSystemd();
  const office = { dir, name: "test", state: dir + "-state" };
  const unit = "office-test-cron-office.example";
  const timer = join(unitDir(), unit + ".timer");
  const service = join(unitDir(), unit + ".service");
  mkdirSync(unitDir(), { recursive: true });
  writeFileSync(timer, "generated timer");
  writeFileSync(service, "service");
  await run(recordTimers(office, "cron", [unit]));
  const clear = removeTimers(dir).pipe(Effect.provide(manager.layer));
  writeFileSync(service, "owner edits");
  expectOfficeError(await failureOf(clear), "changed");
  expect(manager.calls).toEqual([]);
  expect(existsSync(timer)).toBe(true);
  writeFileSync(service, "service");
  manager.overrides.set(unit + ".timer", { fragment: "/other/unit" });
  expectOfficeError(await failureOf(clear), "loaded from");
  expect(manager.calls).toEqual([]);
  manager.overrides.clear();
  await run(clear);
  expect(await run(readTimers(dir))).toBeUndefined();
  expect(existsSync(timer)).toBe(false);
  expect(existsSync(service)).toBe(false);
  rmSync(dir, { recursive: true });
});

test("foreign and modified machine claims survive; stopping the recorded server preserves consent until release", async () => {
  const dir = mkdtempSync(join(tmpdir(), "claim-"));
  const manager = fakeUserSystemd();
  const office = { name: "studio", dir };
  const unit = "office-studio-opencode.service";
  const path = join(unitDir(), unit);
  const profile = join(dir, "profile");
  mkdirSync(unitDir(), { recursive: true });
  writeFileSync(path, "unit");
  writeFileSync(profile, "modified");
  await run(writeMachine({ office, consented: "fixture", files: [
    { kind: "file", path, sha256: sha256("unit"), package: null, service: "opencode" },
    { kind: "file", path: profile, sha256: sha256("original"), package: null },
  ] }));
  expectOfficeError(await failureOf(release(dir + "-copy").pipe(Effect.provide(manager.layer))), "refusing release");
  expect(manager.calls).toEqual([]);
  await run(stopServer(dir).pipe(Effect.provide(manager.layer)));
  expect(manager.calls).toContain(`stop ${unit}`);
  expect(existsSync(path)).toBe(true);
  const state = mkdtempSync(join(tmpdir(), "release-state-"));
  const name = "office-studio-pkg-alpha.test.service";
  const receipts = join(state, "systemd");
  mkdirSync(receipts);
  writeFileSync(join(receipts, name + ".json"), JSON.stringify({ owner: "alpha", sha256: sha256("service") }));
  writeFileSync(join(unitDir(), name), "service");
  const applied = {
    format: 1, root: dir, phase: "complete", graph: "a".repeat(64), coreRevision: "b".repeat(40),
    identity: { name: office.name }, office: { state }, packages: [],
  };
  const lines: Array<string> = [];
  const remove = capturingLog(release(dir).pipe(Effect.provide(manager.layer)), lines);
  await run(savePrivate(dir, "applied", { ...applied, root: dir + "-other" }));
  expectOfficeError(await failureOf(remove), "cannot locate its package units to remove");
  expect(existsSync(join(unitDir(), name))).toBe(true);
  expect(await run(readMachine())).toBeDefined();
  await run(savePrivate(dir, "applied", applied));
  expectOfficeError(await failureOf(remove), "Unresolved machine files");
  expect(lines).toContain(`${name}: removed`);
  expect(existsSync(path)).toBe(false);
  expect(existsSync(join(unitDir(), name))).toBe(false);
  expect(existsSync(join(receipts, name + ".json"))).toBe(false);
  rmSync(state, { recursive: true });
  expect(readFileSync(profile, "utf8")).toBe("modified");
  expect((await run(readMachine()))?.files).toHaveLength(1);
  writeFileSync(profile, "original");
  await run(remove);
  expect(await run(readMachine())).toBeUndefined();
  rmSync(dir, { recursive: true });
});

test("a modified native package unit keeps its receipt without preventing an independent stop", async () => {
  const state = mkdtempSync(join(tmpdir(), "receipts-"));
  const manager = fakeUserSystemd();
  const office = { name: "lab", dir: state + "-office", state };
  const folder = join(state, "systemd");
  mkdirSync(folder);
  mkdirSync(unitDir(), { recursive: true });
  for (const owner of ["alpha", "beta"]) {
    const name = `office-lab-pkg-${owner}.test.service`;
    writeFileSync(join(folder, name + ".json"), JSON.stringify({ owner, sha256: sha256("original") }));
    writeFileSync(join(unitDir(), name), owner === "alpha" ? "changed" : "original");
  }
  expectOfficeError(await failureOf(removeRecordedUnits(office).pipe(Effect.provide(manager.layer))), "changed");
  expect(existsSync(join(folder, "office-lab-pkg-alpha.test.service.json"))).toBe(true);
  expect(existsSync(join(folder, "office-lab-pkg-beta.test.service.json"))).toBe(false);
  expect(existsSync(join(unitDir(), "office-lab-pkg-beta.test.service"))).toBe(false);
  rmSync(join(unitDir(), "office-lab-pkg-alpha.test.service"));
  rmSync(state, { recursive: true });
});
