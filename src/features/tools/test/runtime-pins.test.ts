import { afterEach, beforeEach, expect, test } from "bun:test";
import { failureOf, run } from "../../../../test/support/effect.ts";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { defaultPins, editLock } from "../../../versions.ts";
import { readApplied, wantedPins, writeApplied } from "../runtime-pins.ts";
import { fixtureOffice } from "../../../../test/support/office.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "office-runtime-pins-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

test("wanted pins refuse a lock with no runtime section", async () => {
  await run(editLock(dir, (sections) => {
    sections.tools.set("core:bun", { version: "1.4.4" });
  }));

  const office = await fixtureOffice(dir, { tools: { executor: { version: defaultPins.executor.version } } });
  expect((await failureOf(wantedPins(office))).message).toContain("office.lock has no matching resolution for executor, mise, sfw; run office pin");
});

test("applied pins track only the three tools and preserve the highest executor", async () => {
  const office = { state: dir };
  const higher = { ...defaultPins, executor: { ...defaultPins.executor, version: "2.0.0-beta.60" } };

  await run(writeApplied(office, higher));
  await run(writeApplied(office, defaultPins));
  const expected = { pins: defaultPins, highest: { executor: higher.executor.version } };

  expect(JSON.parse(readFileSync(join(dir, "applied.json"), "utf8"))).toEqual(expected);
  expect(await run(readApplied(office))).toEqual(expected);
});

test("applied pins reject leftover opencode keys as excess properties", async () => {
  const office = { state: dir };
  const valid = { pins: defaultPins, highest: { executor: defaultPins.executor.version } };

  for (const [record, key] of [
    [{ ...valid, pins: { ...valid.pins, opencode: defaultPins.executor } }, "pins.opencode"],
    [{ ...valid, highest: { ...valid.highest, opencode: "2.3.0" } }, "highest.opencode"],
  ] as const) {
    writeFileSync(join(dir, "applied.json"), JSON.stringify(record));
    expect((await failureOf(readApplied(office))).message).toContain(`${key}: Expected no excess property`);
  }
});
