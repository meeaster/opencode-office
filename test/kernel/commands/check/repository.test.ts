import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { versionChecks } from "../../../../src/commands/check/repository.ts";
import { Schema } from "effect";
import { runtimeBinding } from "../../../../src/runtime-policy.ts";
import { OfficeConfig, pinnedTools } from "../../../../src/schema.ts";
import { loadOffice } from "../../../../src/office.ts";
import type { Office } from "../../../../src/office.ts";
import { defaultPins, writeLock } from "../../../../src/versions.ts";
import { writeApplied } from "../../../../src/features/tools/runtime-pins.ts";
import { collectReports } from "../../../support/check-report.ts";
import { run } from "../../../support/effect.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "office-check-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function versionReports(office: Office) {
  const { report, reports } = collectReports();

  await run(versionChecks(office, report));

  return reports;
}

async function pinned(version: string) {
  const config = Schema.decodeUnknownSync(OfficeConfig)({ name: "t", state: "./state", tools: { executor: version } });
  const office = await run(loadOffice(dir, config));
  const pins = { ...defaultPins, executor: { ...defaultPins.executor, version } };
  for (const tool of pinnedTools) {
    pins[tool] = { ...pins[tool], policy: runtimeBinding(office, tool) };
  }
  await run(writeLock(dir, pins));
  return { office, pins };
}

test("matching policies and applied versions distinguish pinned and tracked runtimes", async () => {
  const { office, pins } = await pinned("2.0.0-beta.64");
  await run(writeApplied(office, pins));
  const reports = await versionReports(office);

  expect(reports).toEqual([[true, "versions", expect.stringContaining("executor 2.0.0-beta.64 (pinned)")]]);
  expect(reports[0][2]).toContain("track release");
});

test("an Executor downgrade is reported as pending and refused", async () => {
  const { office } = await pinned("2.0.0-beta.48");
  await run(writeApplied(office, { ...defaultPins, executor: { ...defaultPins.executor, version: "2.0.0-beta.64" } }));
  const reports = await versionReports(office);

  expect(reports).toEqual([
    [true, "versions", expect.stringContaining("executor 2.0.0-beta.48")],
    ["warn", "pending upgrade", expect.stringContaining("executor 2.0.0-beta.64 → 2.0.0-beta.48 (refused: older than the 2.0.0-beta.64 this office has run)")],
  ]);
});
