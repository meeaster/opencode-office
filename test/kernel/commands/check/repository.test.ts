import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Report } from "../../../../src/commands/check/context.ts";
import { effectCheck, versionChecks } from "../../../../src/commands/check/repository.ts";
import { type Office } from "../../../../src/office.ts";
import { effectVersion } from "../../../../src/tool.ts";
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

test("the executable's effect is an exact version, which the drift check and the install command name", () => {
  expect(effectVersion).toMatch(/^\d+\.\d+\.\d+$/);
});

async function effectReports(files: Record<string, string>, packages = "") {
  writeFileSync(join(dir, "office.yaml"), `name: t\nopencode: { mode: host, url: http://127.0.0.1:49374 }\nstate: ./state\n${packages}`);

  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  }

  const reports: Parameters<Report>[] = [];

  await run(effectCheck(await readOffice(dir), (...result) => { reports.push(result); }));

  return reports;
}

const fix = `pnpm add --save-dev --save-exact effect@${effectVersion}`;

test("effect at the office's root at the executable's version passes", async () => {
  expect(await effectReports({ "node_modules/effect/package.json": JSON.stringify({ name: "effect", version: effectVersion }) })).toEqual([
    [true, "effect", `${effectVersion} at the office's root, the executable's`],
  ]);
});

test("effect at another version warns with both versions and the install command", async () => {
  expect(await effectReports({ "node_modules/effect/package.json": JSON.stringify({ name: "effect", version: "4.0.0" }) })).toEqual([
    ["warn", "effect", `the office's root has 4.0.0 and the executable carries ${effectVersion}; ${fix} installs the executable's`],
  ]);
});

test("a malformed effect package.json warns with the reason", async () => {
  expect(await effectReports({ "node_modules/effect/package.json": "{ \"version\": 4 }" })).toEqual([
    ["warn", "effect", `can't read node_modules/effect/package.json (version: Expected string); ${fix} installs the executable's ${effectVersion}`],
  ]);
});

test("no effect is no line, unless the office has a package of its own with an office.ts", async () => {
  expect(await effectReports({})).toEqual([]);
  expect(await effectReports({ "packages/notes/package.json": "{}" }, "packages:\n  - name: notes\n")).toEqual([]);
  expect(await effectReports({ "packages/notes/office.ts": "" }, "packages:\n  - name: notes\n")).toEqual([
    ["warn", "effect", `not installed at the office's root, which tsc and the editor need for the office's own packages; ${fix} installs the executable's ${effectVersion}`],
  ]);
});
