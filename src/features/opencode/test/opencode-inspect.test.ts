import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { ConfigProvider, Effect } from "effect";

import { appConfigDirVariable as configDirVariable, appPanelsDirVariable as panelsDirVariable } from "../../../lib/env.ts";
import { installPanel, locate } from "../desktop.ts";
import { inspect } from "../inspect.ts";
import { run } from "../../../../test/support/effect.ts";
import { definitionText, packageJsonText, writePackage } from "../../../../test/support/test-package.ts";

let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "office-inspect-")));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** `effect` on an app machine in this test's folder. */
function onApp<A, E, R>(effect: Effect.Effect<A, E, R>) {
  return Effect.provideService(effect, ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: { [configDirVariable]: join(root, "app"), [panelsDirVariable]: join(root, "panels") } }));
}

function write(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

test("inspect lists a desktop panel only by this office's own record, and a bundle that isn't a regular file as missing", async () => {
  const office = join(root, "office");
  const bundle = join(office, "packages/common/gui/dist/gui-experimental.cjs");
  write(join(office, "office.yaml"), "name: sample\nopencode: { mode: host, url: http://127.0.0.1:49374 }\npackages: [{name: common}]\n");
  writePackage(join(office, "packages/common/office.ts"), definitionText("{}"));
  write(bundle, "module.exports = {}");
  const where = await run(onApp(locate()));

  if (where.kind !== "app") {
    throw new Error("the app machine variables should locate a local app machine");
  }
  await run(installPanel(where.machine, { name: "sample", dir: office }, { name: "common", bundle }));
  const desktop = async () => (await run(onApp(inspect(office, undefined)))).filter(line => line.startsWith("desktop: "));
  // No sync recorded the package declaring it, so it is only retained.
  expect(await desktop()).toEqual(["desktop: retained panel, not declared by its package (bundle present; listed in app-machine opencode.json)"]);

  // A record that is a link, or another office's record, is not this office's panel.
  const record = join(root, "panels/common/office-panel.json");
  const backup = `${record}.original`;
  renameSync(record, backup);
  symlinkSync(backup, record);
  expect(await desktop()).toEqual(["desktop: no panel installation recorded here for this office"]);
  rmSync(record);
  write(record, readFileSync(backup, "utf8").replace('"sample"', '"another-office"'));
  expect(await desktop()).toEqual(["desktop: no panel installation recorded here for this office"]);
  renameSync(backup, record);

  const installed = join(root, "panels/common/gui-experimental.cjs");
  rmSync(installed);
  mkdirSync(installed);
  expect(await desktop()).toEqual(["desktop: retained panel, not declared by its package (bundle missing or not a regular file; listed in app-machine opencode.json)"]);
});

test("inspect names a package's OpenCode registration at the definition its package.json declares", async () => {
  const office = join(root, "office");
  write(join(office, "office.yaml"), "name: sample\nopencode: { mode: host, url: http://127.0.0.1:49374 }\npackages: [{name: common}]\n");
  write(join(office, "packages/common/src/definition.ts"), 'throw new Error("inspect must not import the definition")');
  write(join(office, "packages/common/package.json"), packageJsonText("common", "src/definition.ts"));
  write(join(office, ".office/resolved/opencode-assets.json"), JSON.stringify({ common: { state: "unavailable" } }));

  expect(await run(onApp(inspect(office, undefined)))).toContain("[office] OpenCode registration unavailable at last sync: packages/common/src/definition.ts#setup");
});
