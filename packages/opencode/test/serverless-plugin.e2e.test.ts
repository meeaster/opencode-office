import { expect, test } from "bun:test";
import { existsSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { commitProject } from "../../../test/support/typed-project.ts";
import { installFirewall, lifecycleProject } from "../../../test/e2e/lifecycle-project.fixture.ts";
import { gitAt, write } from "./opencode-scope.fixture.ts";

test("serverless OpenCode delivers a pinned plugin with bound settings and withdraws before deselection", async () => {
  using f = await lifecycleProject(true, false, true);
  const repo = join(f.root, "folio");
  write(join(repo, "package.json"), JSON.stringify({
    name: "@team/folio", version: "1.0.0", type: "module", exports: "./index.ts",
    peerDependencies: { "@office/core": "*", effect: "4.2.1" },
  }));
  write(join(repo, "index.ts"), `
    import { Schema } from "effect";
    import { Package } from "@office/core/sdk";
    import { opencode } from "@office/core/opencode/handles";
    export const Folio = Package.declare(import.meta.url, { id: "folio", description: "Fixture" }, Package.define({
      settings: Schema.Struct({ edition: Schema.String }),
      setup: ctx => opencode.plugins.add(ctx, { directory: "plugin" }),
    }));
  `);
  write(join(repo, "plugin/index.ts"), `
    import { Effect } from "effect";
    import { packageFolderOf, readAppliedSettings } from "@office/core/sdk/applied-settings";
    export const probe = root => Effect.runSync(Effect.all([
      packageFolderOf(import.meta.dirname, "folio"), readAppliedSettings(root, "folio"),
    ]));
    export default { id: "folio", async setup() {} };
  `);
  gitAt(repo, f.env, "init", "-q");
  const manifest = JSON.parse(f.read("package.json"));
  manifest.dependencies["@team/folio"] = `git+${pathToFileURL(repo)}#${commitProject(repo)}`;
  f.write("package.json", JSON.stringify(manifest));
  const select = (withPlugin: boolean) => f.write("office.ts", `
    import { Effect } from "effect";
    import { Office } from "@office/core";
    import { Tools } from "@office/core/tools";
    import { MiseIntegration } from "@office/core/mise-integration";
    import { OpenCode } from "@office/core/opencode";
    import { Folio } from "@team/folio";
    export default Office.define({ name: "studio", state: ${JSON.stringify(f.state)} }, Effect.gen(function* () {
      yield* Tools(); yield* MiseIntegration();
      ${withPlugin ? 'yield* OpenCode(); yield* Folio({ edition: "bound" });' : ""}
    }));
  `);
  select(true);
  f.cli(0, "install", "--resolve");
  installFirewall(f);
  f.consent();
  f.cli(0, "sync");
  expect(JSON.parse(f.read(".office/runtime/synced.json")).jobs).toEqual([]);
  const copy = ".opencode/plugins/folio/index.js";
  const liveSettings = join(f.dir, ".office/runtime/settings.json");
  renameSync(liveSettings, liveSettings + ".saved");
  const probe = Bun.spawnSync([process.execPath, "-e", `import { probe } from "./${copy}"; console.log(JSON.stringify(probe(process.cwd())))`], { cwd: f.dir, env: f.env });
  renameSync(liveSettings + ".saved", liveSettings);
  expect(probe.exitCode, probe.stderr.toString()).toBe(0);
  const [folder, settings] = JSON.parse(probe.stdout.toString());
  expect(folder).toStartWith(join(f.dir, ".office/runtime/plugins/folio/"));
  expect(existsSync(folder)).toBe(true);
  expect(settings).toEqual({ edition: "bound" });
  f.cli(0, "up");
  expect(f.files()).toEqual([]);
  expect(f.take().filter(line => /systemctl .* (?:start|enable|restart) /.test(line))).toEqual([]);
  expect(f.cli(0, "check")).not.toMatch(/WARN|FAIL/);
  const binary = join(f.home, ".opencode/bin/opencode");
  const before = readFileSync(binary);
  expect(f.cli(0, "opencode", "upgrade")).toContain("Run opencode upgrade by hand");
  expect(readFileSync(binary)).toEqual(before);
  f.cli(0, "opencode", "withdraw");
  select(false);
  f.cli(0, "sync");
  for (const path of [".opencode", ".office/opencode", ".office/runtime/plugins", ".office/packages/folio", ".office/packages/opencode"]) {
    expect(existsSync(join(f.dir, path)), path).toBe(false);
  }
}, 60_000);
