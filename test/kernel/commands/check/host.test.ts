import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { toolsNotes } from "../../../../src/commands/check/host.ts";
import { run } from "../../../support/effect.ts";
import { Schema } from "effect";
import { loadOffice } from "../../../../src/office.ts";
import { OfficeConfig } from "../../../../src/schema.ts";

test("a mise minimum_release_age setting in machine.mise.toml or mise.toml other than the office's is noted, since the environment wins", async () => {
  const dir = mkdtempSync(join(tmpdir(), "office-check-"));

  try {
    writeFileSync(join(dir, "machine.mise.toml"), '[settings]\nminimum_release_age = "24h"\n');
    writeFileSync(join(dir, "mise.toml"), '[tools]\nnode = "26.13.1"\n');
    const office = await run(loadOffice(dir, Schema.decodeUnknownSync(OfficeConfig)({ name: "t", minimum_release_age: "1d" })));

    expect(await run(toolsNotes(office))).toEqual([]);

    writeFileSync(join(dir, "mise.toml"), '[settings]\nminimum_release_age = "7d"\n');
    expect(await run(toolsNotes(office))).toEqual([
      `mise.toml sets minimum_release_age = "7d" under [settings], but the office's environment sets MISE_MINIMUM_RELEASE_AGE=1d, which wins wherever it is loaded; remove the setting or change the office's age`,
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
