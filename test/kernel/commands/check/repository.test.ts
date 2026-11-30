import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Report } from "../../../../src/commands/check/context.ts";
import { versionChecks } from "../../../../src/commands/check/repository.ts";
import { type Office } from "../../../../src/office.ts";
import { defaultPins, writeLock } from "../../../../src/versions.ts";
import { writeApplied } from "../../../../src/features/tools/runtime-pins.ts";
import { run } from "../../../support/effect.ts";
import { readOffice } from "../../../support/office.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "office-check-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function versionReports(office: Office) {
  const reports: Parameters<Report>[] = [];

  await run(versionChecks(office, (...result) => { reports.push(result); }));

  return reports;
}

test.each(["2.0.0-beta.64", "2.0.0-beta.48"])("a locked and applied Executor %s passes the pin checks", async (version) => {
  writeFileSync(join(dir, "office.yaml"), `name: t\nopencode: { mode: host, url: http://127.0.0.1:49374 }\nstate: ./state\ntools:\n  executor: ${version}\n`);

  const office = await readOffice(dir);
  const pins = { ...defaultPins, executor: { ...defaultPins.executor, version } };
  await run(writeLock(dir, pins));
  await run(writeApplied(office, pins));
  const reports = await versionReports(office);

  expect(reports).toEqual([[true, "versions", expect.stringContaining(`executor ${version}`)]]);
});

test("an Executor downgrade is reported as pending and refused", async () => {
  writeFileSync(join(dir, "office.yaml"), "name: t\nopencode: { mode: host, url: http://127.0.0.1:49374 }\nstate: ./state\ntools:\n  executor: 2.0.0-beta.48\n  sfw: 1.0.0\n");

  const office = await readOffice(dir);
  await run(writeLock(dir, { ...defaultPins, executor: { ...defaultPins.executor, version: "2.0.0-beta.48" }, sfw: { ...defaultPins.sfw, version: "1.0.0" } }));
  await run(writeApplied(office, { ...defaultPins, executor: { ...defaultPins.executor, version: "2.0.0-beta.64" } }));
  const reports = await versionReports(office);

  expect(reports).toEqual([
    [true, "versions", expect.stringContaining("sfw 1.0.0")],
    ["warn", "pending upgrade", expect.stringContaining("executor 2.0.0-beta.64 → 2.0.0-beta.48 (refused: older than the 2.0.0-beta.64 this office has run)")],
  ]);
});
