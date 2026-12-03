import { expect, test } from "bun:test";
import { Result } from "effect";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { syncLines as sync } from "../../../../test/support/sync.fixture.ts";
import { systemPlatformVariable } from "../../../lib/env.ts";
import { machinePlatform, systemApplies } from "../system.ts";
import { run as runEffect } from "../../../../test/support/effect.ts";
import { installedPackages } from "../../../loader/definitions/inventory.ts";
import { requiredPackages } from "../../../loader/sources/selection.ts";
import { project } from "../projection.ts";
import { mise } from "../../../../packages/mise-integration/handles.ts";
import type { Recipe } from "../../../../packages/mise-integration/handles.ts";
import { demo, dir, fragment, mode, notes, office, on, ready, recipe, systemOffice, write } from "./package-system.fixture.ts";
import { readOffice } from "../../../../test/support/office.ts";

systemOffice();

const syncPackages = async () => sync(await readOffice(office), { scope: "packages" });

test("native directories allow children; absent and conditional files own paths without requiring presence", async () => {
  demo(recipe({ description: "Example" }));
  mode(on);
  write(ready(), "");
  const file = join(office, "packages/demo/system/bootstrap.toml");
  write(file, `[bootstrap.directories."~/.config/demo"]\nmode="0755"\n[bootstrap.files."~/.config/demo/old"]\nstate="absent"\n[bootstrap.files."~/.config/demo/optional"]\nos="macos"\ncontent="mac"\n`);
  const manifest = join(office, "packages/demo/office.ts");
  expect((await syncPackages()).join("\n")).not.toContain("FAILED");
  expect((await notes()).notes).toContain("Example is set up on this machine");
  const original = fragment();
  const target = join(dir, "home/.config/demo/old");
  write(file, `${readFileSync(file, "utf8")}[bootstrap.directories.${JSON.stringify(target)}]\nmode="0755"\n`);
  expect((await syncPackages()).join("\n")).toContain(`${target} claimed by both`);
  expect(fragment()).toBe(original);
  // A contributed recipe's setting must default to off too.
  write(file, readFileSync(file, "utf8").replace(`[bootstrap.directories.${JSON.stringify(target)}]\nmode="0755"\n`, ""));
  write(manifest, readFileSync(manifest, "utf8").replace('"system": Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false)))', '"system": Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true)))'));
  expect((await syncPackages()).join("\n")).toContain("system recipe demo: its setting system must be declared type: boolean with default: false, so it defaults to off");
  expect(fragment()).toBe(original);
});

test("a recipe refuses bootstrap files with hooks or tables outside bootstrap", async () => {
  demo();
  mode(on);
  const bootstrap = join(office, "packages/demo/system/bootstrap.toml");

  for (const table of ["bootstrap.hooks", "tools"]) {
    write(bootstrap, `[bootstrap.packages]\n[${table}]\n`);
    expect((await sync(await readOffice(office))).join("\n")).toContain(`FAILED package demo: ${table}: Expected no excess property`);
    expect(fragment()).toBe("");
  }
});

test("the machine's platform comes from os-release and the kernel, unless the variable names one", async () => {
  process.env[systemPlatformVariable] = "debian-13-arm64";

  expect(await runEffect(machinePlatform())).toBe("debian-13-arm64");

  delete process.env[systemPlatformVariable];

  const detected = await runEffect(machinePlatform());

  if (process.platform === "linux") {
    expect(detected).toMatch(/^[a-z0-9]+-[0-9.]+-(?:amd64|arm64)(?:-wsl)?$/);
  } else {
    expect(detected).toBeUndefined();
  }
});

async function readDemo() {
  const loaded = await readOffice(office);
  const inventory = await runEffect(installedPackages(loaded, new Set(requiredPackages)));
  const item = inventory.installed.find(candidate => candidate.entry.name === "demo");

  if (!item) {
    throw new Error(inventory.problems.map(problem => problem.message).join("\n"));
  }

  return { loaded, item };
}

test("a recipe applies only when office.yaml explicitly enables its setting", async () => {
  demo();
  mode();
  const rows = [{ id: mise.recipes.id, value: recipe() }];
  const { loaded: unset, item: first } = await readDemo();

  expect(await runEffect(systemApplies(unset, { ...first, ...Result.getOrThrow(project(first, rows)) }))).toBe(false);

  mode(on);
  const { loaded, item } = await readDemo();
  const projected = { ...item, ...Result.getOrThrow(project(item, rows)) };
  expect(await runEffect(systemApplies(loaded, projected))).toBe(true);
  projected.entry = { ...projected.entry, settings: { system: "true" } };
  expect(await runEffect(systemApplies(loaded, projected))).toBe(false);
});

/** Syncs with each recipe override in turn and expects the sync to name `reason`. */
async function refusesRecipes(cases: Array<[Partial<Recipe>, string]>) {
  mode(on);

  for (const [overrides, reason] of cases) {
    demo(recipe(overrides));
    expect((await sync(await readOffice(office))).join("\n")).toContain(reason);
  }
}

test("recipes validate bootstrap paths, prepare scripts and platforms", async () => {
  await refusesRecipes([
    [{ bootstrap: "../b.toml" }, "must not climb out with .."],
    [{ prepare: "scripts/p.ts" }, "must be a .sh file in the package"],
    [{ platforms: ["Ubuntu 24.04"] }, "must be a platform such as ubuntu-24.04-amd64-wsl"],
  ]);
});

test("recipes validate readiness paths and environment", async () => {
  await refusesRecipes([
    [{ ready: ["usr/bin/d"] }, "must be an absolute path"],
    [{ env: { PATH: "/bin" } }, "is set by office itself"],
    [{ env: { DEMO_BROWSER: "one\ntwo" } }, "must be one line of plain text"],
  ]);
});
