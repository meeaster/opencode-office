// The secret-scanning package: the gitleaks hook's config is seeded only with commit-hooks.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { sharedToolsLock } from "../../../test/support/test-package.ts";
import { syncUnit, writeUnit } from "../../../test/support/typed-unit.ts";

const scratch: Array<string> = [];

afterEach(() => {
  for (const dir of scratch.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function synced(commitHooks: boolean) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "secret-scanning-")));
  scratch.push(root);
  const dir = join(root, "office");
  writeUnit(dir, {
    imports: `
      import { SecretScanning } from "@office/core/secret-scanning";
      import { CommitHooks } from "@office/core/commit-hooks";
    `,
    program: commitHooks ? "yield* CommitHooks(); yield* SecretScanning();" : "yield* SecretScanning();",
  });
  writeFileSync(join(dir, "office.lock"), sharedToolsLock(
    "  core:bun: { version: 1.4.4 }",
    "  aqua:gitleaks/gitleaks: { version: 8.30.1 }",
    "  aqua:pre-commit/pre-commit: { version: 4.7.0 }",
  ));
  await syncUnit(dir);
  return dir;
}

test("with commit-hooks, the office gets the gitleaks hook's config", async () => {
  const dir = await synced(true);

  // gitleaks git takes no file names; upstream's gitleaks-system hook passes them unless told not to.
  expect(readFileSync(join(dir, ".pre-commit-config.yaml"), "utf8")).toContain("      - id: gitleaks-system\n        pass_filenames: false\n");
});

test("without commit-hooks, it gets no config", async () => {
  expect(existsSync(join(await synced(false), ".pre-commit-config.yaml"))).toBe(false);
});
