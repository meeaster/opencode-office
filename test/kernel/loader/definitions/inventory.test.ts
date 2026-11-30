import { afterEach, beforeEach, expect, test } from "bun:test";
import { Effect } from "effect";
import { failureOf, run } from "../../../support/effect.ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { resolvePackages } from "../../../../src/loader/sources/selection.ts";
import { validateReplacement } from "../../../../src/loader/definitions/inventory.ts";
import { definitionText, writePackage } from "../../../support/test-package.ts";
import { readOffice } from "../../../support/office.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "office-packages-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

test("a replacement is checked with each selected optional provider it can import, active or not, and not with one office.yaml leaves out", async () => {
  const office = join(dir, "office");
  const consumer = join(office, "packages/consumer");
  const shared = "  - name: shared\n    repo: https://example.com/shared.git\n    path: packages/shared\n    ref: main\n";

  writePackage(join(consumer, "office.ts"), definitionText("{}"));
  write(join(consumer, "shared.ts"), "");
  write(join(consumer, "package.json"), JSON.stringify({ name: "@office/consumer", office: { definition: "./office.ts", integrations: { "@office/shared": "./shared.ts" } } }));

  const candidate = async (yaml: string) => {
    write(join(office, "office.yaml"), `name: t\nopencode: { mode: host, url: http://127.0.0.1:49374 }\npackages:\n  - name: consumer\n${yaml}`);
    const loaded = await readOffice(office);

    return resolvePackages(loaded).pipe(Effect.flatMap(({ packages }) => {
      const item = packages.find(pkg => pkg.entry.name === "consumer");

      return item === undefined ? Effect.die("no consumer") : validateReplacement(loaded, item);
    }));
  };

  expect((await failureOf(await candidate(shared))).message).toBe("package shared: not synced yet; run office sync");
  expect((await run(await candidate(""))).entry.name).toBe("consumer");
});
