import { afterEach, beforeEach, expect, test } from "bun:test";
import { failureOf, run } from "../../../../test/support/effect.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { defaultPins, editLock } from "../../../versions.ts";
import { readApplied, wantedPins } from "../runtime-pins.ts";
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

  const office = await fixtureOffice(dir, {});
  expect((await failureOf(wantedPins(office))).message).toContain("office.lock has no matching resolution for mise, sfw; run office pin");
});

test("applied pins reject unknown keys as excess properties", async () => {
  const office = { state: dir };
  const valid = { pins: defaultPins };

  for (const [record, key] of [
    [{ ...valid, pins: { ...valid.pins, opencode: defaultPins.mise } }, "pins.opencode"],
    [{ ...valid, extra: true }, "extra"],
  ] as const) {
    writeFileSync(join(dir, "applied.json"), JSON.stringify(record));
    expect((await failureOf(readApplied(office))).message).toContain(`${key}: Expected no excess property`);
  }
});
