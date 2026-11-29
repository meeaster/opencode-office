import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { syncLines as sync } from "../../../../test/support/sync.fixture.ts";
import { envFilePath } from "../../machine/paths.ts";
import { grantConsent } from "../../machine/record.ts";
import { loadOffice } from "../../../office.ts";
import { systemPlatformVariable } from "../system.ts";
import { definitionText, settingsSchema, writePackage } from "../../../../test/support/test-package.ts";
import { readAppliedSettings } from "../../../../sdk/applied-settings-legacy.ts";
import { demo, fragment, mode, notes, office, on, ready, recipe, systemOffice, write } from "./package-system.fixture.ts";

systemOffice();

const systemPart = `# The system setup of package demo: Demo Browser from the distribution. office setup offers to apply it on this machine, from your terminal (mise asks for sudo); nothing else does, and what it installs stays when it is turned off.
[vars]
office_package_demo = "{{ config_source | canonicalize | dirname }}/../../packages/demo"

[bootstrap.hooks.pre-packages]
description = "Prepare Demo Browser from the distribution"
run = "bash \\"{{ vars.office_package_demo }}/scripts/prepare.sh\\""

# Demo's packages.
[bootstrap.packages]
"apt:demo-browser" = "latest"

[bootstrap.files."/etc/demo.conf"]
os = "linux"
content = "on\\n"
`;

test("an office that opts in on a supported host gets the setup in the fragment and the variable in the environment file, and check looks for what it installs", async () => {
  demo();
  mode("host", on);
  grantConsent(loadOffice(office), "");

  const changes = await sync(loadOffice(office));

  expect(changes).toContain("wrote package demo's system setup, Demo Browser from the distribution, to .office/mise/demo.toml: office setup offers to apply it on this machine (mise asks for sudo); nothing else does");
  expect(fragment()).toEndWith(`\n\n${systemPart}`);
  expect(fragment()).toContain('[tasks."demo:install"]');
  expect(readFileSync(envFilePath(), "utf8")).toContain("export DEMO_BROWSER='/usr/bin/demo-browser'\n");
  expect(await notes()).toEqual({
    ok: false,
    notes: [
      "mise setup in .office/mise/demo.toml",
      "Demo is missing from ~/.local/bin/demo; office up installs it (or mise install, or mise run demo:install, once the office's tools are linked)",
      `Demo Browser from the distribution isn't set up on this machine yet (missing ${ready()}): run office setup in a terminal, which offers to apply it (mise asks for sudo)`,
    ],
  });

  write(ready(), "");

  expect((await notes()).notes).toContain("Demo Browser from the distribution is set up on this machine");
  // A second sync changes nothing: the setup is written once, and applying it is the user's.
  expect((await sync(loadOffice(office))).filter((line) => line.includes("system setup"))).toEqual([]);
});

test("two enabled recipes setting the same variable are named and the variable is omitted", async () => {
  demo();
  mode("host", on);
  const config = join(office, "office.yaml");
  const other = join(office, "packages/other");

  writePackage(join(other, "office.ts"), definitionText(`{
    settings: ${settingsSchema({ system: false })},
    setup(ctx) {
      recipes.add(ctx, ${JSON.stringify(recipe({ name: "other", prepare: undefined }))});
    },
  }`, 'const recipes = Registry.legacy({ id: "mise-integration.recipes", schema: { type: "object" } });'));
  write(join(other, "system/bootstrap.toml"), "[bootstrap.packages]\n");
  write(config, `${readFileSync(config, "utf8")}  - name: other\n${on}`);
  grantConsent(loadOffice(office), "");

  expect(await sync(loadOffice(office))).toContain(`FAILED packages demo and other both set DEMO_BROWSER in their system recipes, so ${envFilePath()} sets neither; remove it from one`);
  expect(readFileSync(envFilePath(), "utf8")).not.toContain("DEMO_BROWSER");
});

test("the system recipe is independent of the install's setting, and off by default", async () => {
  demo();
  mode("host", "    settings:\n      host: false\n      system: true\n");

  await sync(loadOffice(office));

  expect(fragment()).not.toContain("[tasks.");
  expect(fragment()).toEndWith(`so it applies in every folder.\n\n${systemPart}`);
  expect(fragment()).not.toContain("[tools]");

  mode("host");

  const changes = await sync(loadOffice(office));

  expect(changes).toContain("removed package demo's system setup, Demo Browser from the distribution, from .office/mise/demo.toml: its system setting is off; what it installed stays on the machine");
  expect(fragment()).not.toContain("bootstrap");
  expect(fragment()).toContain('[tasks."demo:install"]');
  expect((await notes()).notes.some((note) => note.includes("Demo Browser"))).toBe(false);
});

test("it applies only on the platforms the block names, in host mode, and a platform without -wsl is no WSL machine", async () => {
  demo();
  // Sync and check decide alike (systemState), so one sync stands for each platform it doesn't name.
  process.env[systemPlatformVariable] = "ubuntu-24.04-amd64";
  mode("host", "    settings:\n      host: false\n      system: true\n");
  await sync(loadOffice(office));

  expect(fragment()).not.toContain("bootstrap");

  for (const [platform, why] of [
    ["ubuntu-24.04-amd64", "this machine is ubuntu-24.04-amd64, not ubuntu-24.04-amd64-wsl or debian-13-arm64"],
    ["ubuntu-22.04-amd64-wsl", "this machine is ubuntu-22.04-amd64-wsl, not ubuntu-24.04-amd64-wsl or debian-13-arm64"],
    ["", "this machine is a platform office can't identify, not ubuntu-24.04-amd64-wsl or debian-13-arm64"],
  ]) {
    process.env[systemPlatformVariable] = platform;

    // Opting in where it can't apply is noted, without failing check.
    expect(await notes()).toEqual({ ok: true, notes: [`Demo Browser from the distribution isn't set up: ${why}`] });
  }

  // A block's platform without -wsl covers the machine under WSL too.
  process.env[systemPlatformVariable] = "debian-13-arm64-wsl";
  await sync(loadOffice(office));

  expect(fragment()).toContain("[bootstrap.packages]");

  mode("container", on);

  expect(await sync(loadOffice(office))).toContain(
    "removed package demo's system setup, Demo Browser from the distribution, from .office/mise/demo.toml: the office runs OpenCode in its container (opencode: container); what it installed stays on the machine",
  );
  expect(fragment()).toBe("");
});

test("the built-in browser package leaves agent-browser's own Chromium alone by default, and with system_chrome sets up Google Chrome from apt", async () => {
  const browser = (settings: string) => write(join(office, "office.yaml"), `name: t\nopencode:\n  mode: host\n  url: http://127.0.0.1:49999\npackages:\n  - name: browser\n${settings}`);
  const text = () => readFileSync(join(office, ".office/mise/browser.toml"), "utf8");

  browser("");
  grantConsent(loadOffice(office), "");
  await sync(loadOffice(office));

  expect(text()).not.toContain("bootstrap");
  expect(text()).toContain('[tasks."browser:install"]');
  expect(readFileSync(envFilePath(), "utf8")).not.toContain("AGENT_BROWSER_EXECUTABLE_PATH");

  browser("    settings:\n      browse: false\n      system_chrome: true\n");
  await sync(loadOffice(office));

  const fragmentText = text();

  expect(fragmentText).not.toContain('[tasks."browser:install"]');
  expect(fragmentText).toContain('office_package_browser = "{{ config_source | canonicalize | dirname }}/../../.office/packages/browser"\n');
  expect(fragmentText).toContain('run = "bash \\"{{ vars.office_package_browser }}/scripts/google-chrome-apt-source.sh\\""');

  for (const name of ["google-chrome-stable", "libnss3-tools", "fonts-noto-color-emoji", "fonts-noto-cjk", "unattended-upgrades"]) expect(fragmentText).toContain(`"apt:${name}" = "latest"`);

  expect(fragmentText).toContain('"origin=Google LLC,label=Google,codename=stable,site=dl.google.com";');
  expect(readFileSync(envFilePath(), "utf8")).toContain("export AGENT_BROWSER_EXECUTABLE_PATH='/usr/bin/google-chrome-stable'\n");
  expect(readAppliedSettings(office, "browser")).toMatchObject({ browse: false, system_chrome: true });

  // A container-mode office never gets it, whatever the setting says.
  write(join(office, "office.yaml"), "name: t\nopencode: container\npackages:\n  - name: browser\n    settings:\n      system_chrome: true\n");
  await sync(loadOffice(office));

  expect(existsSync(join(office, ".office/mise/browser.toml"))).toBe(false);
  expect(readFileSync(join(office, "machine.packages.toml"), "utf8")).toContain('\n"npm:agent-browser" = "0.43.0" # browser\n');
});
