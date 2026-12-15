import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startCompose } from "../../src/commands/compose.ts";
import { requireDocker } from "../../src/commands/setup.ts";
import { readCompose } from "../../src/features/recovery/native.ts";
import { defaultPins } from "../../src/versions.ts";
import { run } from "../support/effect.ts";
import { readUnit, unitPackage, writeUnit } from "../support/typed-unit.ts";
import { preparePackageServices, setupServiceFiles } from "../../src/features/compose/package-services.ts";

let home: string;
let root: string;
let calls: string;
const path = process.env.PATH;
const select = (enabled: boolean) => writeUnit(root, { packages: [{ name: "demo", settings: { enabled } }] });

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "office-empty-"));
  root = join(home, "office");
  const bin = join(home, "bin");
  calls = join(home, "calls");
  mkdirSync(bin);
  writeFileSync(calls, "");
  writeFileSync(join(bin, "docker"), `#!/bin/sh
echo "$*" >> "${calls}"
if [ "$1" = compose ] && [ "$2" = -p ]; then [ -f "$7" ] || exit 1; fi
`, { mode: 0o755 });
  process.env.PATH = `${bin}:${path}`;
  unitPackage(root, "demo", '{ servicesSetting: "enabled", settings: Schema.Struct({ enabled: Schema.Boolean }) }');
  writeFileSync(join(root, "packages/demo/compose.yaml"), "services:\n  demo:\n    image: busybox\n");
});
afterEach(() => {
  process.env.PATH = path;
  rmSync(home, { recursive: true, force: true });
});

test("the setup Docker prerequisite follows the package service setting", async () => {
  for (const enabled of [true, false]) {
    select(enabled);
    const { office, gather } = await readUnit(root);
    writeFileSync(calls, "");
    await run(requireDocker(await run(setupServiceFiles(office, gather))));
    expect(readFileSync(calls, "utf8")).toBe(enabled ? "info\ncompose version\nbuildx version\n" : "");
  }
});

async function start(enabled: boolean) {
  select(enabled);
  const { office, gather } = await readUnit(root);
  const services = await run(preparePackageServices(office, false, gather));
  await run(startCompose(office, services.files, defaultPins, services.apply));
  return office;
}

test("disabling the last package service shuts down the recorded project before removing its include", async () => {
  const office = await start(true);
  await start(false);
  const command = `compose -p office-t --project-directory ${root} -f ${join(office.state, "packages/demo/include.yaml")}`;
  expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual([
    `${command} up -d --build --remove-orphans`, `${command} down`,
  ]);
  expect(await run(readCompose(root))).toBeUndefined();
});

test("starting without services or a previous project never invokes Docker", async () => {
  await start(false);
  expect(readFileSync(calls, "utf8")).toBe("");
  expect(await run(readCompose(root))).toBeUndefined();
});
