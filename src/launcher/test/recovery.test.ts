import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expectOfficeError, failureOf, run } from "../../../test/support/effect.ts";
import { readMachine, writeMachine } from "../../features/machine/record.ts";
import { savePrivate } from "../records.ts";
import { sha256 } from "../../lib/hash.ts";
import { release } from "../../commands/launcher/release.ts";

test("foreign and modified machine claims survive release, and a pending shutdown record that can't be read refuses it before any file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "claim-"));
  const office = { name: "studio", dir };
  const profile = join(dir, "profile");
  writeFileSync(profile, "modified");
  await run(writeMachine({ office, consented: "fixture", files: [
    { kind: "file", path: profile, sha256: sha256("original"), package: null },
  ] }));
  expectOfficeError(await failureOf(release(dir + "-copy")), "refusing release");

  await run(savePrivate(dir, "pending-hooks", { format: 1, root: dir + "-other", runs: [], checksum: sha256("[]") }));
  expectOfficeError(await failureOf(release(dir)), "Cannot release machine: Inconsistent pending hook record");
  expect((await run(readMachine()))?.files).toHaveLength(1);
  await run(savePrivate(dir, "pending-hooks", { format: 1, root: dir, runs: [], checksum: sha256("[]") }));

  expectOfficeError(await failureOf(release(dir)), "Unresolved machine files");
  expect(readFileSync(profile, "utf8")).toBe("modified");
  expect((await run(readMachine()))?.files).toHaveLength(1);
  writeFileSync(profile, "original");
  await run(release(dir));
  expect(await run(readMachine())).toBeUndefined();
  rmSync(dir, { recursive: true });
});
