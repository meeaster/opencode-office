import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import definition from "../office.ts";
import { run } from "../../../test/support/effect.ts";
import { machineFixture } from "../../../test/support/machine.fixture.ts";
import { sharedToolsLock } from "../../../test/support/test-package.ts";
import { syncUnit, writeUnit } from "../../../test/support/typed-unit.ts";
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

test("sync leaves identical Zsh settings untouched and updates changed settings in place", async () => {
  const dir = fixture.office;
  const path = join(dir, ".office/data/shell/settings.zsh");
  const sync = (theme: "disabled" | "powerlevel10k") => run(definition.sync!({
    office: { dir, name: "test", launcher: "office" }, machineData: join(fixture.dir, "data/shell"),
    settings: { theme, plugins: ["git"] }, entries: () => [], exclude: () => Effect.void, updateExcluded: () => Effect.succeed([]),
  }));
  await sync("powerlevel10k");
  chmodSync(path, 0o600);
  utimesSync(path, 1, 1);
  const before = statSync(path);
  await sync("powerlevel10k");
  expect(statSync(path)).toMatchObject({ ino: before.ino, mtimeMs: before.mtimeMs, mode: before.mode });
  await sync("disabled");
  expect(readFileSync(path, "utf8")).toBe("ZSH_THEME=''\nplugins=(git)\n");
  expect(statSync(path)).toMatchObject({ ino: before.ino, mode: before.mode });
});

test("an old release does not satisfy the generated mise hook", async () => {
  const dir = fixture.office;
  writeUnit(dir, {
    imports: 'import { Shell } from "@office/core/shell";',
    program: 'yield* Shell({ plugins: ["git"] });',
  });
  writeFileSync(join(dir, "office.lock"), sharedToolsLock("  core:bun: { version: 1.4.4 }"));
  await syncUnit(dir);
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
