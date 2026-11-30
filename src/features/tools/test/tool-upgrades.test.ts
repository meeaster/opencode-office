import { expect, test } from "bun:test";
import { existsSync, readdirSync, readlinkSync, rmSync } from "node:fs";
import { join } from "node:path";
import { readRecord } from "../../../../packages/tools/applied.ts";
import { projectionPath, toolsState } from "../applied.ts";
import { syncLines as sync } from "../../../../test/support/sync.fixture.ts";
import { officeTools } from "../../../../test/support/test-package.ts";
import { run } from "../../../../test/support/effect.ts";
import { active, apply, dir, fakeMise, lock, measured, office, provides, requires, resolved, script, seeded, select, sha, stagingOffice, write } from "./tool-staging.fixture.ts";
import { readOffice } from "../../../../test/support/office.ts";

stagingOffice();

test("a newer desired release waits for an upgrade, which stages every change before switching any; a failed stage switches nothing", async () => {
  await seeded();
  requires("alpha", "core:bun", "1.4.4", "bun");
  provides("gamma", "widget", "1.0.0", ["1.0.0", "1.1.0"]);
  select("alpha", "gamma");
  await sync(await readOffice(office), { scope: "packages" });
  await lock({ "core:bun": { version: "1.4.4" } });
  expect((await apply(fakeMise())).ok).toBe(true);

  // A bump and the owner's new provider version: plain apply keeps what is active; a consumer needing the newer one is told to upgrade.
  select("alpha", "gamma, settings: {version: 1.1.0}");
  await sync(await readOffice(office), { scope: "packages" });
  await lock({ "core:bun": { version: "1.4.5" } });
  const held = await active();

  expect(await apply(fakeMise())).toEqual({ ok: true, lines: ["tool widget 1.0.0 stays active; 1.1.0 is desired: office up --upgrade switches to it", "tool core:bun 1.4.4 stays active; 1.4.5 is desired: office up --upgrade switches to it"] });
  expect(await active()).toEqual(held);
  expect(await resolved("core:bun", "bun", "1.4.5")).toEqual({ status: "upgrade-pending", version: "1.4.4" });

  // A staging task that fails, before the other tool: nothing staged, nothing switched.
  const broken = await apply(fakeMise({ failing: ["widget"] }), true);

  expect(broken.lines.slice(-2)).toEqual(["FAILED staging tool widget@1.1.0 with its package's task stage failed (exit 1): task stage failed", "FAILED nothing was staged or switched"]);
  expect(await active()).toEqual(held);

  // The widget stages, then mise's own verification of bun's download fails: neither switches, and mise's words are what fails.
  const failed = await apply(fakeMise({ broken: { "core:bun": "Checksum mismatch for file bun-linux-x64.zip" } }), true);

  expect(failed.ok).toBe(false);
  expect(failed.lines.at(-1)).toBe("FAILED staged widget, but no tool was switched");
  expect(failed.lines.at(-2)).toBe("FAILED installing tool core:bun@1.4.5 failed (exit 1): mise ERROR Failed to install core:bun@1.4.5: Checksum mismatch for file bun-linux-x64.zip");
  expect(await active()).toEqual(held);

  const upgraded = await apply(fakeMise(), true);

  expect(upgraded.lines).toEqual([`switched tool widget 1.1.0 (was 1.0.0): widget ${sha(script("widget", "1.1.0"))}`, `switched tool core:bun 1.4.5 (was 1.4.4): ${measured("core:bun", "1.4.5")}`]);
  expect(await resolved("core:bun", "bun", "1.4.5")).toMatchObject({ status: "ready", version: "1.4.5" });
  expect(readlinkSync(join(projectionPath(await readOffice(office)), "widget"))).toBe(join(dir, "state/tools/provided/widget/1.1.0/widget"));
  expect(existsSync(held.projection ?? "")).toBe(false);
});

test("an upgrade refuses a downgrade, a desired release below a minimum or off the owner's hold before staging anything, and a stage mise can't complete switches nothing", async () => {
  await seeded();
  requires("alpha", "core:bun", "1.4.4", "bun");
  select("alpha");
  await sync(await readOffice(office), { scope: "packages" });
  await lock({ "core:bun": { version: "1.4.5" } });
  expect((await apply(fakeMise())).ok).toBe(true);
  const before = await active();

  const refusals: [() => Promise<void>, string][] = [
    [() => lock({ "core:bun": { version: "1.4.4" } }), "FAILED refused tool core:bun 1.4.4: it is older than 1.4.5, the highest version applied here, and a tool is never downgraded"],
    [() => lock({ "core:bun": { version: "1.4.3" } }), "FAILED office.lock records tool core:bun 1.4.3, below the 1.4.4 package alpha needs; run office bump"],
    [() => lock({}), "FAILED office.lock has no release of tool core:bun, which package alpha requires; run office bump"],
    [async () => { await lock({ "core:bun": { version: "1.4.6" } }); write(join(office, "machine.toml"), '[tools]\nbun = "1.4.5"\n'); }, "FAILED machine.toml holds tool bun at 1.4.5, but office.lock records 1.4.6; run office bump"],
  ];

  for (const [arrange, refusal] of refusals) {
    await arrange();
    const mise = fakeMise();
    const result = await apply(mise, true);

    expect(result.ok).toBe(false);
    expect(result.lines).toEqual([refusal, "FAILED no tool was installed or switched"]);
    expect(mise.calls).toEqual([]);
    expect(await active()).toEqual(before);
  }

  // A prerequisite mise needs and doesn't find fails the stage with mise's error; nothing is substituted or switched.
  rmSync(join(office, "machine.toml"));
  await lock({ "core:bun": { version: "1.4.6" } });
  const missing = fakeMise({ broken: { "core:bun": "unzip is required to extract bun-linux-x64.zip but was not found" } });
  const prerequisite = await apply(missing, true);

  expect(prerequisite.lines).toEqual(["FAILED installing tool core:bun@1.4.6 failed (exit 1): mise ERROR Failed to install core:bun@1.4.6: unzip is required to extract bun-linux-x64.zip but was not found", "FAILED nothing was staged or switched"]);
  expect(missing.calls.map(call => call.argv[2])).toEqual(["install"]);
  expect(readdirSync(join(dir, "state/tools/managed/core%3Abun")).filter(name => name.startsWith("1.4.6"))).toEqual([]);
  expect(await active()).toEqual(before);
});

test("each run reconciles executables with the current consumers: nothing stages while every executable they name is applied, and a new executable of the same version is staged", async () => {
  await seeded();
  requires("alpha", "aqua:FiloSottile/age", "1.3.2", "age");
  select("alpha");
  await sync(await readOffice(office), { scope: "packages" });
  const age = officeTools.find(tool => tool.tool === "aqua:FiloSottile/age");
  const version = age?.version ?? "";

  await lock({ "aqua:FiloSottile/age": { version } });
  const unchanged = fakeMise();

  // Every executable the consumers name is applied already: nothing stages.
  expect(await apply(unchanged)).toEqual({ ok: true, lines: [] });
  expect(unchanged.calls).toEqual([]);

  // A package needing a third executable of the same version: plain up stages it.
  requires("beta", "aqua:FiloSottile/age", "1.3.2", "age-plugin");
  select("alpha", "beta");
  await sync(await readOffice(office), { scope: "packages" });
  const more = await apply(fakeMise());

  expect(more.lines).toHaveLength(1);
  expect(more.lines[0]).toStartWith(`added executables of tool aqua:FiloSottile/age ${version}: ${measured("aqua:FiloSottile/age", version)}, `);
  expect(existsSync(join(projectionPath(await readOffice(office)), "age-plugin"))).toBe(true);
});

test("each run reconciles executables with the current consumers: a deselected tool leaves PATH, and its highest version still bars a downgrade", async () => {
  await seeded();
  requires("alpha", "aqua:FiloSottile/age", "1.3.2", "age");

  // bun, applied and then deselected, leaves PATH; its highest version is still recorded.
  requires("gamma", "core:bun", "1.4.5", "bun");
  select("alpha", "gamma");
  await sync(await readOffice(office), { scope: "packages" });
  await lock({ "core:bun": { version: "1.4.5" } });
  expect((await apply(fakeMise())).ok).toBe(true);
  select("alpha");
  await sync(await readOffice(office), { scope: "packages" });
  expect((await apply(fakeMise())).lines).toEqual(["tool core:bun left PATH: no package requires it here any more"]);
  expect(existsSync(join(projectionPath(await readOffice(office)), "bun"))).toBe(false);
  expect((await run(readRecord(toolsState(await readOffice(office))))).highest["core:bun"]).toBe("1.4.5");

  // Selected again at a lower release, it is refused before staging.
  requires("delta", "core:bun", "1.4.4", "bun");
  select("alpha", "delta");
  await sync(await readOffice(office), { scope: "packages" });
  await lock({ "core:bun": { version: "1.4.4" } });
  const lower = fakeMise();

  expect((await apply(lower)).lines).toEqual(["FAILED refused tool core:bun 1.4.4: it is older than 1.4.5, the highest version applied here, and a tool is never downgraded", "FAILED no tool was installed or switched"]);
  expect(lower.calls).toEqual([]);
});
