import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { failureOf, run } from "../../../test/support/effect.ts";
import { guardVersion, recordVersion } from "../version.ts";

let machineData: string;
beforeEach(() => { machineData = mkdtempSync(join(tmpdir(), "executor-version-")); });
afterEach(() => rmSync(machineData, { recursive: true, force: true }));

function definition(tag: string, digest = `@sha256:${"a".repeat(64)}`) {
  return { machineData, compose: `services:\n  executor:\n    image: registry.example:5000/team/service:${tag}${digest}\n` };
}

test("the guard distinguishes an absent definition from an unpinned image", async () => {
  expect((await failureOf(guardVersion({ machineData }))).message).toContain("no Compose definition");
  expect((await failureOf(guardVersion(definition("2.0.0", "")))).message).toContain("SHA-256 digest");
});

test("a registry port leaves numeric prereleases and the final release in SemVer order", async () => {
  let previous = "2.0.0-beta.9";
  await run(recordVersion(definition(previous)));
  for (const next of ["2.0.0-beta.49", "2.0.0-beta.90", "2.0.0"]) {
    await run(guardVersion(definition(next)));
    await run(recordVersion(definition(next)));
    const error = await failureOf(guardVersion(definition(previous)));
    expect(error.message).toContain(`pins ${previous}. Update @office/core or your executor package to one that pins at least ${next}`);
    previous = next;
  }
});
