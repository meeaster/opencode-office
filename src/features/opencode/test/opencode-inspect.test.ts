import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { ConfigProvider, Effect, Schema } from "effect";

import { appConfigDirVariable as configDirVariable, appPanelsDirVariable as panelsDirVariable } from "../../../lib/env.ts";
import { installPanel, locate } from "../../../../packages/opencode/panels.ts";
import { loadOffice } from "../../../office.ts";
import { OfficeConfig } from "../../../schema.ts";
import { inspectProject } from "../inspect.ts";
import { run } from "../../../../test/support/effect.ts";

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
  const project = await run(loadOffice(office, Schema.decodeUnknownSync(OfficeConfig)({ name: "sample" })));
  const selected = new Set(["common"]);
  const assets = new Map<string, { panel: string }>();
  write(bundle, "module.exports = {}");
  const where = await run(onApp(locate()));

  if (where.kind !== "app") {
    throw new Error("the app machine variables should locate a local app machine");
  }
  await run(installPanel(where.machine, { name: "sample", dir: office }, { name: "common", bundle }));
  const desktop = async () => (await run(onApp(inspectProject(office, project, { selected, assets })))).filter(line => line.startsWith("desktop: "));
  // A previously delivered panel need not still be declared.
  expect(await desktop()).toEqual(["desktop: retained panel, not declared by its package (bundle present; listed in app-machine opencode.json)"]);

  assets.set("common", { panel: "gui/dist/gui-experimental.cjs" });
  expect(await desktop()).toEqual(["desktop: common (bundle present; listed in app-machine opencode.json)"]);
  assets.clear();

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
