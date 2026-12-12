import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Schema } from "effect";
import definition from "../office.ts";
import { run } from "../../../test/support/effect.ts";
import { machineFixture, makeOffice } from "../../../test/support/machine.fixture.ts";
import { readOffice } from "../../../test/support/office.ts";
import { syncLines } from "../../../test/support/sync.fixture.ts";
import { grantConsent } from "../../../src/features/machine/record.ts";
import { marker } from "../pins.ts";

test("shell defaults, overrides and plugin names are checked before writing Zsh", () => {
  if (!definition.settings) {
    throw new Error("missing shell settings");
  }
  const decode = Schema.decodeUnknownSync(definition.settings);
  expect(decode({})).toEqual({ theme: "powerlevel10k", plugins: ["git", "zsh-autosuggestions", "zsh-bat", "fast-syntax-highlighting"] });
  expect(decode({ theme: "disabled", plugins: ["git"] })).toEqual({ theme: "disabled", plugins: ["git"] });
  expect(decode({ plugins: [] }).plugins).toEqual([]);
  expect(() => decode({ plugins: ["git", "git"] })).toThrow();
  expect(() => decode({ plugins: ["$(echo bad)"] })).toThrow();
});

const fixture = machineFixture({ scratchHome: true });

test("an old release does not satisfy the generated mise hook", async () => {
  const dir = fixture.office;
  makeOffice(dir, { packages: "packages:\n  - name: shell\n    settings: { plugins: [git] }\n" });
  const office = await readOffice(dir);
  await run(grantConsent(office, ""));
  await syncLines(office);
  const fragment = await Bun.file(join(dir, ".office/mise/shell.toml")).text();
  expect(fragment).toContain(`postinstall = "test -f \\"$HOME/.local/share/office/shell/current/${marker}\\" ||`);
});

test("a bad checksum keeps the previous selection", () => {
  const root = mkdtempSync(join(tmpdir(), "shell-install-"));
  try {
    const current = join(root, "current");
    mkdirSync(join(root, "old"));
    writeFileSync(join(root, "old/release-old.json"), "{}");
    symlinkSync("old", current);
    const preload = join(root, "offline.ts");
    writeFileSync(preload, 'globalThis.fetch = async () => new Response("incorrect archive");');
    const result = Bun.spawnSync([process.execPath, "--preload", preload, join(import.meta.dir, "../scripts/install.ts")], {
      env: { ...process.env, OFFICE_SHELL_DIR: root },
    });
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain("SHA-256 mismatch");
    expect(readlinkSync(current)).toBe("old");
    expect(existsSync(join(current, marker))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
