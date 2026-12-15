import { expectSyncRefusal, machineFixture, machineOffice as readOffice } from "../../../test/support/machine.fixture.ts";
import { beforeEach, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { syncUnit, unitPackage, writeUnit } from "../../../test/support/typed-unit.ts";
import { globalConfD } from "../../../src/features/mise-integration/machine-files.ts";
import { grantConsent } from "../../../src/features/machine/record.ts";
import { hostFolders } from "../../../test/support/machine-folders.ts";
import { sharedToolsLock } from "../../../test/support/test-package.ts";
import { run } from "../../../test/support/effect.ts";

let office: string;

const fixture = machineFixture();

beforeEach(() => {
  ({ office } = fixture);
  // The office's sync then finds the office package's shared tools recorded.
  mkdirSync(office);
  writeFileSync(join(office, "office.lock"), sharedToolsLock("  core:bun: { version: 1.4.4 }"));
});

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

test("a rejected candidate applies nothing: it keeps the machine record, the global link and a deselected package's plugin bundle", async () => {
  const writeConfig = (...packages: Array<string>) => writeUnit(office, {
    identity: { name: "test" }, packages: ["first", ...packages],
    imports: 'import { Browser } from "@office/core/browser";', program: "yield* Browser();",
  });

  for (const name of ["first", "second"]) {
    unitPackage(office, name, `{setup: c =>
      references.add(c, {name:"guide",url:"https://example.invalid/guide"}),
    }`, `import { references } from "@office/core/references/handles";`, ["references"]);
  }

  unitPackage(office, "editor", '{ setup: ctx => opencode.plugins.add(ctx, { directory: "plugin" }) }', 'import { opencode } from "@office/core/opencode/handles";', ["opencode"]);
  write(join(office, "packages/editor/plugin/index.ts"), "export default () => ({});");
  writeConfig("editor");
  await run(grantConsent(await readOffice(office), ""));
  await syncUnit(office);
  const link = join(await run(globalConfD()), "office-test-1-browser.toml");
  const plugin = join(office, ".opencode/plugins/editor/index.js");
  const generation = join(office, ".office/data/references/resolved.json");
  const before = readFileSync(generation);
  expect(readFileSync(link, "utf8")).toContain("postinstall =");
  expect(existsSync(plugin)).toBe(true);
  const installed = () => lstatSync(join(office, ".office/packages/office")).ino;
  const previousCopy = installed();
  const record = readFileSync(hostFolders().machineRecord);
  const bundle = readFileSync(plugin);
  writeConfig("second");
  await expectSyncRefusal(office, "claimed by both");
  expect(installed()).toBe(previousCopy);
  expect(readFileSync(generation)).toEqual(before);
  expect(readFileSync(hostFolders().machineRecord)).toEqual(record);
  expect(readFileSync(link, "utf8")).toContain("postinstall =");
  expect(readFileSync(plugin)).toEqual(bundle);

  unitPackage(office, "second", "{}");
  writeConfig("second", "gone");
  await expectSyncRefusal(office, "gone");
  expect(installed()).toBe(previousCopy);
  expect(readFileSync(plugin)).toEqual(bundle);
  expect(readFileSync(hostFolders().machineRecord)).toEqual(record);
  expect(readFileSync(link, "utf8")).toContain("postinstall =");

  writeConfig("second");
  await syncUnit(office);
  expect(existsSync(hostFolders().machineRecord)).toBe(true);
  expect(readFileSync(link, "utf8")).toContain("postinstall =");
  expect(existsSync(plugin)).toBe(false);
});
