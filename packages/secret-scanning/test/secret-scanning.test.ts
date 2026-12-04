// The secret-scanning package: the gitleaks hook's config is seeded only with commit-hooks.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { changeText, isFailure } from "../../../src/lib/change.ts";
import { sync } from "../../../src/commands/sync.ts";
import { run } from "../../../test/support/effect.ts";
import { readOffice } from "../../../test/support/office.ts";
import { sharedToolsLock } from "../../../test/support/test-package.ts";

const scratch: Array<string> = [];

afterEach(() => {
  for (const dir of scratch.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function synced(packages: ReadonlyArray<string>): Promise<string> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "secret-scanning-")));

  scratch.push(dir);
  writeFileSync(join(dir, "office.yaml"), `name: test\nopencode: { mode: host, url: http://127.0.0.1:49374 }\npackages:\n${packages.map(name => `  - name: ${name}\n`).join("")}`);
  writeFileSync(join(dir, "office.lock"), sharedToolsLock("  aqua:gitleaks/gitleaks: { version: 8.30.1 }", "  aqua:pre-commit/pre-commit: { version: 4.7.0 }"));
  expect((await run(sync(await readOffice(dir)))).filter(isFailure).map(changeText)).toEqual([]);

  return dir;
}

test("with commit-hooks, the office gets the gitleaks hook's config", async () => {
  const dir = await synced(["commit-hooks", "secret-scanning"]);

  // gitleaks git takes no file names; upstream's gitleaks-system hook passes them unless told not to.
  expect(readFileSync(join(dir, ".pre-commit-config.yaml"), "utf8")).toContain("      - id: gitleaks-system\n        pass_filenames: false\n");
});

test("without commit-hooks, it gets no config", async () => {
  expect(existsSync(join(await synced(["secret-scanning"]), ".pre-commit-config.yaml"))).toBe(false);
});
