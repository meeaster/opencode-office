import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Predicate } from "effect";

import { officeInstructions } from "../plugin/instructions.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "office-instructions-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

test("sessions are told the office's minimum release age while Socket Firewall is on", async () => {
  writeFileSync(join(dir, "office.yaml"), "name: t\nopencode: { mode: host, url: http://127.0.0.1:49374 }\n");
  expect(await Effect.runPromise(officeInstructions(dir))).toContain("Package managers take only releases at least 3d old (`minimum_release_age` in `office.yaml`)");

  writeFileSync(join(dir, "office.yaml"), "name: t\nopencode: { mode: host, url: http://127.0.0.1:49374 }\nminimum_release_age: 36h\n");
  expect(await Effect.runPromise(officeInstructions(dir))).toContain("at least 36h old");

  writeFileSync(join(dir, "office.yaml"), "name: t\nopencode: { mode: host, url: http://127.0.0.1:49374 }\nminimum_release_age: 0d\n");
  expect(await Effect.runPromise(officeInstructions(dir))).toContain("Package managers take new releases as soon as they're published.");

  writeFileSync(join(dir, "office.yaml"), "name: t\nopencode: { mode: host, url: http://127.0.0.1:49374 }\ntools:\n  sfw: { enabled: false }\n");
  expect(await Effect.runPromise(officeInstructions(dir))).not.toContain("Socket Firewall");
});

test("outside an office a session is told nothing, and an office.yaml that isn't YAML fails naming it", async () => {
  expect(await Effect.runPromise(officeInstructions(dir))).toBe("");

  writeFileSync(join(dir, "office.yaml"), "name: [t\n");
  const error = await Effect.runPromise(Effect.flip(officeInstructions(dir)));

  expect(Predicate.isTagged(error, "OfficeInstructionsError")).toBe(true);
  expect(error.path).toBe(join(dir, "office.yaml"));
  expect(error.message).toStartWith(`${join(dir, "office.yaml")}: `);
});

test("an office.yaml that doesn't match the schema is the text sessions get, listing its fields", async () => {
  writeFileSync(join(dir, "office.yaml"), "name: t\nopencode: { mode: host, url: http://127.0.0.1:49374 }\nunknown_key: 1\n");

  expect(await Effect.runPromise(officeInstructions(dir))).toStartWith("# This office's office.yaml is not valid\n\n`office` commands refuse to run here until these fields are fixed:\n\n- unknown_key");
});
