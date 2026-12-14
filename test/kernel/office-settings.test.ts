import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readUnit, writeUnit } from "../support/typed-unit.ts";

test("Socket Firewall is on exactly while machine.mise.toml has the sfw line", async () => {
  const parent = mkdtempSync(join(tmpdir(), "office-settings-"));
  try {
    const cases: Array<[string, string | undefined, boolean]> = [
      ["absent", undefined, false],
      ["without", '[tools]\npnpm = "12.29.0"\n', false],
      ["with", '[tools]\npnpm = "12.29.0"\n"github:SocketDev/sfw-free" = { version = "1.16.1", minimum_release_age = "0d" }\n', true],
    ];
    for (const [name, text, on] of cases) {
      const dir = join(parent, name);
      writeUnit(dir);
      if (text !== undefined) {
        writeFileSync(join(dir, "machine.mise.toml"), text);
      }
      expect((await readUnit(dir)).office.socketFirewall).toBe(on);
    }
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});