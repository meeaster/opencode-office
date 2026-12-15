import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectOfficeError, failureOf, run } from "../../../../test/support/effect.ts";
import { savePrivate } from "../../../launcher/records.ts";
import { privateRecordPath } from "../../../project/receipt.ts";
import { shutdownCompose } from "../compose.ts";
import { readCompose, recordCompose } from "../native.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "compose-recovery-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("failed shutdown retains the recorded project for retry", async () => {
  const office = { name: "studio", dir: join(dir, "office"), state: join(dir, "state") };
  mkdirSync(office.dir);
  const file = join(office.dir, "compose.yaml");
  writeFileSync(file, "services: {cache: {image: redis}}\n");
  await run(recordCompose(office, [file]));
  const record = await run(readCompose(office.dir));
  if (!record) {
    throw new Error("missing Compose record");
  }
  const path = process.env.PATH;
  writeFileSync(join(dir, "docker"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  process.env.PATH = dir;
  try {
    expectOfficeError(await failureOf(shutdownCompose(record)), "retained shutdown record");
    expect(await run(readCompose(office.dir))).toEqual(record);
  } finally {
    process.env.PATH = path;
  }
});

test("an obsolete record names the shutdown command and the exact file to remove", async () => {
  await run(savePrivate(dir, "compose", { format: 1 }));
  const error = await failureOf(readCompose(dir));
  expectOfficeError(error, "docker compose -p office-<name> down");
  expect(error.message).toContain(`delete ${await run(privateRecordPath(dir, "compose"))}`);
});
