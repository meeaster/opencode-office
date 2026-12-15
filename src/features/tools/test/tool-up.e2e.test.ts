import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lifecycleProject } from "../../../../test/e2e/lifecycle-project.fixture.ts";
import { fakeRegistry } from "../../../../test/support/test-package.ts";
import { defaultPins } from "../../../versions.ts";

test("provider readiness stops up before services; a missing tool with SFW off stops it after Compose and before hooks", async () => {
  using f = await lifecycleProject();
  const tools = 'import { tools } from "@office/core/tools/handles";';
  f.pkg("needsbat", `{
    setup: ctx => tools.require(ctx, { name: "aqua:sharkdp/bat", minimum: "0.26.1", bin: "bat" }),
    up: () => Effect.sync(() => { writeFileSync(process.env.HOME + "/up-ran", ""); return []; }),
  }`, tools, 'requires: ["tools"]');
  f.pkg("widget", `{
    settings: Schema.Struct({ version: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("1.0.0"))) }),
    setup: ctx => tools.provide(ctx, { name: "widget", versionSetting: "version", install: mise.task("stage"), releases: () => [], bin: "widget" }),
  }`, `${tools} import { mise } from "@office/core/mise-integration/handles";`, 'requires: ["tools", "mise-integration"]');
  f.write("packages/local/widget/mise.toml", '[tasks.stage]\nrun = "true"\n');
  writeFileSync(join(f.bin, "mise"), `#!/bin/sh
${fakeRegistry}
case "$1" in --version) echo ${defaultPins.mise.version} ;; *) echo "mise $*" >> "$HOME/calls" ;; esac
`);
  f.write("compose.yaml", "services: {cache: {image: redis}}\n");
  f.select(["needsbat", "widget"]);
  f.cli(0, "pin");
  f.sync();
  f.take();
  expect(f.cli(1, "up")).toContain("tool widget 1.0.0 isn't among the releases its provider lists");
  expect(f.take().filter(line => /^(docker|systemctl) /.test(line))).toEqual([]);
  expect(existsSync(join(f.home, "up-ran"))).toBe(false);

  f.select(["needsbat"]);
  expect(f.sync()).toContain("not selecting releases of tool aqua:sharkdp/bat yet");
  f.take();
  const failed = f.cli(1, "up");
  const calls = f.take();
  expect(failed).toContain("Socket Firewall is off");
  expect(failed).toContain("no shared tool was selected, installed or switched");
  expect(calls.some(line => / up -d /.test(line))).toBe(true);
  expect(calls.filter(line => /^mise (install|upgrade|use) |^systemctl .*\benable\b/.test(line))).toEqual([]);
  expect(existsSync(join(f.home, "up-ran"))).toBe(false);
  expect(JSON.parse(readFileSync(join(f.state, "applied.json"), "utf8")).pins.mise.version).toBe(defaultPins.mise.version);
}, 30_000);
