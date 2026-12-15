import { expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { packageProject } from "../support/package-project.ts";

test("commands import the installed provider, never edited deliveries; check and sync refuse unknown bytes", async () => {
  using o = await packageProject();
  o.declare("provider", "{}");
  o.write("packages/local/provider/value.ts", 'export const value = "clean";');
  o.declare("consumer", '{commands:{"consumer show":{summary:"show",run: () => Console.log(value)}}}', 'import { value } from "../provider/value.ts";', ["provider"]);
  o.select(["consumer", "provider"]);
  o.sync();
  expect(o.cli(0, "consumer", "show")).toContain("clean");

  const path = ".office/packages/provider/value.ts";
  const edited = `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(o.path("probe"))}, "ran"); export const value = "edited";`;
  o.write(path, edited);
  expect(o.cli(0, "consumer", "show")).toContain("clean");
  expect(o.cli(0, "--help")).toContain("consumer show");
  o.cli(0, "cron", "list");
  expect(o.cli(1, "check")).toContain("provider: delivery missing or changed");
  expect(o.sync(1)).toContain("unowned or changed");
  expect(o.read(path)).toBe(edited);
  expect(o.has("probe")).toBe(false);
  rmSync(o.path(".office/packages/provider"), { recursive: true });
  o.sync();
  expect(o.read(path)).toContain("clean");
  expect(o.cli(0, "consumer", "show")).toContain("clean");
}, 60_000);

test("a missing prerequisite blocks setup, sync and commands before any package setup runs", async () => {
  using o = await packageProject();
  o.sync();
  const before = o.read(".office/runtime/settings.json");
  o.declare("early", `{setup: () => Effect.sync(() => writeFileSync(${JSON.stringify(o.path("early-ran"))},"ran"))}`);
  o.declare("needy", `{commands:{"needy run":{summary:"run",run: () => Effect.sync(() => writeFileSync(${JSON.stringify(o.path("ran"))},"ran"))}}}`, "", ["absent", "references"]);
  o.select(["early", "needy"]);
  for (const args of [["sync", "--packages"], ["needy", "run"], ["--help"]]) {
    const output = o.cli(1, ...args);
    expect(output).toContain("needy");
    expect(output).toContain("absent");
    expect(o.read(".office/runtime/settings.json")).toBe(before);
    expect(o.has("early-ran")).toBe(false);
    expect(o.has("ran")).toBe(false);
  }
}, 60_000);

test("check refuses an installed but never synced project without running package checks", async () => {
  using o = await packageProject();
  o.declare("early", `{check: () => Effect.sync(() => { writeFileSync(${JSON.stringify(o.path("ran"))},"ran"); return []; })}`);
  o.select(["early"]);
  expect(o.cli(1, "check")).toContain("office sync");
  expect(o.has("ran")).toBe(false);
  expect(o.has(".office/packages")).toBe(false);
}, 20_000);

test("check reports a package's applied settings that differ, are missing or malformed, and an entry for a package no longer selected, without writing", async () => {
  using o = await packageProject();
  const { dir, cli } = o;
  const snapshot = join(dir, ".office/runtime/settings.json");
  o.declare("blocked", "{}");
  o.declare("healthy", "{}");
  o.select(["blocked", "healthy"]);
  cli(0, "sync", "--packages");
  const published = JSON.parse(readFileSync(snapshot, "utf8"));

  expect(published.packages).toMatchObject({ blocked: {}, healthy: {} });
  writeFileSync(snapshot, JSON.stringify({ packages: { ...published.packages, blocked: { stale: true }, gone: {} } }));
  const edited = readFileSync(snapshot, "utf8");
  o.write(".office/packages/gone/marker", "old");
  let checked = cli(1, "check");

  expect(checked).toMatch(/^FAIL\s+package blocked: .*settings valid, but \.office\/runtime\/settings\.json holds other settings for it; office sync publishes them/m);
  expect(checked).toMatch(/^ok\s+package healthy: .*settings valid and applied/m);
  expect(checked).toContain(".office/packages/gone/ is not in the current selection (office sync removes it)");
  rmSync(o.path(".office/packages/gone"), { recursive: true });
  expect(checked).toContain(".office/runtime/settings.json holds settings for package gone, which office.ts no longer selects (office sync removes them)");
  expect(readFileSync(snapshot, "utf8")).toBe(edited);

  writeFileSync(snapshot, "{");
  checked = cli(1, "check");
  expect(checked).toMatch(/^FAIL\s+package healthy: .*settings\.json is malformed: .*run office sync to publish it again/m);
  expect(readFileSync(snapshot, "utf8")).toBe("{");

  rmSync(snapshot);
  expect(cli(1, "check")).toMatch(/^FAIL\s+package healthy: .*settings valid, but no applied settings at .*settings\.json/m);
  expect(existsSync(snapshot)).toBe(false);

  cli(0, "sync", "--packages");
  expect(cli(0, "check")).toMatch(/^ok\s+package blocked: .*settings valid and applied/m);
}, 60_000);
