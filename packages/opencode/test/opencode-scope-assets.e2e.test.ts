import { expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ConfigProvider, Effect, Schema } from "effect";
import { standardProgram, typedProject } from "../../../test/support/typed-project.ts";
import { recordPath } from "../../../src/typed-publication/record.ts";
import { run } from "../../../test/support/effect.ts";
import { toolPath } from "../../../src/tool.ts";
import { snapshot } from "./opencode-scope.fixture.ts";

test("compiled sync delivers real Fanout skills independent of the install and the mutable package tree", async () => {
  using f = await typedProject();
  f.write("office.ts", standardProgram('import { Fanout } from "@office/core/fanout";', "yield* Fanout();"));
  f.cli(0, "sync", "--packages");
  const expected = f.read("node_modules/@office/core/packages/fanout/skills/fanout/SKILL.md");
  for (const path of ["node_modules", "packages", ".office/packages"]) {
    rmSync(join(f.dir, path), { recursive: true });
  }
  const probe = Bun.spawnSync([
    process.execPath, "--no-install", "--no-env-file", "--preload", toolPath("test/plugin-host/preload.ts"),
    join(import.meta.dir, "plugin.fanout-probe.fixture.ts"), join(f.dir, ".opencode/plugins/fanout/index.js"),
  ], { env: f.env, cwd: f.home });
  expect(probe.exitCode, probe.stderr.toString()).toBe(0);
  const { id, paths } = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ id: Schema.String, paths: Schema.Array(Schema.String) })))(probe.stdout.toString());
  expect(id).toBe("office.core.fanout");
  expect(paths).toHaveLength(1);
  expect(paths[0]).toStartWith(join(f.dir, ".office/runtime/plugins/fanout/"));
  expect(readFileSync(paths[0], "utf8")).toBe(expected);
}, 30_000);

test("workspace bundles are reused, refreshed on imported edits and preserved on unresolved imports", async () => {
  using f = await typedProject();
  f.write("packages/local/index.ts", `
    import { Package } from "@office/core/sdk";
    import { opencode } from "@office/core/opencode/handles";
    export const Local = Package.declare(import.meta.url, { id: "folio", description: "Fixture" }, Package.define({
      setup: ctx => opencode.plugins.add(ctx, { directory: "plugin" })
    }));
  `);
  f.write("office.ts", standardProgram('import { Local } from "@fixture/local";', "yield* Local();"));
  f.write("packages/local/plugin/index.ts", `
    import { Plugin } from "@opencode/plugin/effect";
    import { Effect } from "effect";
    import { writeFileSync } from "node:fs";
    import { label } from "../route.ts";
    writeFileSync(process.env.HOME + "/imported", "ran");
    export default Plugin.define({ id: label, effect: () => Effect.void });
  `);
  const copy = join(f.dir, ".opencode/plugins/folio");
  f.write("packages/local/route.ts", 'export const label = "edition-a";');
  expect(f.cli(0, "sync", "--packages")).toContain("bundled plugin .opencode/plugins/folio");
  const first = snapshot(copy);
  const receipt = f.read(".office/opencode/bundles.json");
  expect(f.cli(0, "sync", "--packages")).not.toContain("bundled plugin");
  expect(snapshot(copy)).toEqual(first);
  expect(f.read(".office/opencode/bundles.json")).toBe(receipt);
  f.write("packages/local/route.ts", 'export const label = "edition-b";');
  f.cli(0, "sync", "--packages");
  expect(f.read(".opencode/plugins/folio/index.js")).toContain("edition-b");
  expect(f.cli(1, "check")).toContain("plugin bundled to .opencode/plugins/folio");
  const second = snapshot(copy);
  const applied = await run(recordPath(f.dir).pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: f.env }))));
  const record = readFileSync(applied, "utf8");
  expect(JSON.parse(record).phase).toBe("complete");
  const delivered = f.read(".office/packages/folio/route.ts");
  f.write("packages/local/route.ts", 'export { label } from "not-installed";');
  expect(f.cli(1, "sync", "--packages")).toMatch(/cannot bundle plugin folio: .*not-installed/);
  expect(snapshot(copy)).toEqual(second);
  expect(f.read(".office/packages/folio/route.ts")).toBe(delivered);
  expect(readFileSync(applied, "utf8")).toBe(record);
  expect(existsSync(join(f.home, "imported"))).toBe(false);
}, 30_000);
