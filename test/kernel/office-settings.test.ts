import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readUnit, writeUnit } from "../support/typed-unit.ts";

test("Socket Firewall defaults on and only accepts a boolean override", async () => {
  const parent = mkdtempSync(join(tmpdir(), "office-settings-"));
  try {
    for (const enabled of [undefined, false, true]) {
      const dir = join(parent, String(enabled));
      writeUnit(dir, { standard: { tools: { sfw: { pin: "1.16.0", enabled } } } });
      expect((await readUnit(dir)).office.socketFirewall).toBe(enabled ?? true);
    }
    const dir = join(parent, "invalid");
    writeUnit(dir, { program: 'yield* Tools({ sfw: { enabled: "off-ish" } });', imports: 'import { Tools } from "@office/core/tools";' });
    expect(readUnit(dir)).rejects.toThrow("Expected boolean");
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});
