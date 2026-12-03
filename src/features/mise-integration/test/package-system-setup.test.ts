import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { syncLines as sync } from "../../../../test/support/sync.fixture.ts";
import { hostFolders } from "../../../../test/support/machine-folders.ts";
import { grantConsent } from "../../machine/record.ts";
import { run } from "../../../../test/support/effect.ts";
import { systemPlatformVariable } from "../../../lib/env.ts";
import { definitionText, settingsSchema, writePackage } from "../../../../test/support/test-package.ts";
import { readAppliedSettings } from "../../../../sdk/applied-settings.ts";
import { demo, fragment, mode, notes, office, on, ready, recipe, systemOffice, write } from "./package-system.fixture.ts";
import { readOffice } from "../../../../test/support/office.ts";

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
  mode(on);
  await run(grantConsent(await readOffice(office), ""));

  const changes = await sync(await readOffice(office));

  expect(changes).toContain("wrote package demo's system setup, Demo Browser from the distribution, to .office/mise/demo.toml: office setup offers to apply it on this machine (mise asks for sudo); nothing else does");
  expect(fragment()).toEndWith(`\n\n${systemPart}`);
  expect(fragment()).toContain('[tasks."demo:install"]');
  expect(readFileSync(hostFolders().envFile, "utf8")).toContain("export DEMO_BROWSER='/usr/bin/demo-browser'\n");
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
  expect((await sync(await readOffice(office))).filter((line) => line.includes("system setup"))).toEqual([]);
});

test("a variable an enabled recipe sets and another package also sets, in its recipe or its host env, is refused", async () => {
  demo();
  mode(on);
  const config = join(office, "office.yaml");
  const other = join(office, "packages/other");

  await run(grantConsent(await readOffice(office), ""));
  await sync(await readOffice(office));
  const env = readFileSync(hostFolders().envFile, "utf8");

  expect(env).toContain("DEMO_BROWSER");
  writePackage(join(other, "office.ts"), definitionText(`{
    settings: ${settingsSchema({ system: false })},
    setup: ctx => recipes.add(ctx, ${JSON.stringify(recipe({ name: "other", prepare: undefined }))}),
  }`, 'const recipes = Registry.define({ id: "mise-integration.recipes", schema: Schema.Struct({}) });'));
  write(join(other, "system/bootstrap.toml"), "[bootstrap.packages]\n");
  write(config, `${readFileSync(config, "utf8")}  - name: other\n${on}`);

  expect(await sync(await readOffice(office))).toContain("FAILED variable DEMO_BROWSER set by both package demo and package other");
  expect(readFileSync(hostFolders().envFile, "utf8")).toBe(env);

  writePackage(join(other, "office.ts"), definitionText(`{ settings: ${settingsSchema({ system: false })}, host: { env: { DEMO_BROWSER: "/opt/other" } } }`));
  expect(await sync(await readOffice(office))).toContain("FAILED variable DEMO_BROWSER set by both package demo and package other");
  expect(readFileSync(hostFolders().envFile, "utf8")).toBe(env);
});

test("the system recipe is independent of the install's setting, and off by default", async () => {
  demo();
  mode("    settings:\n      host: false\n      system: true\n");

  await sync(await readOffice(office));

  expect(fragment()).not.toContain("[tasks.");
  expect(fragment()).toEndWith(`it applies in every folder.\n\n${systemPart}`);
  expect(fragment()).not.toContain("[tools]");

  mode();

  const changes = await sync(await readOffice(office));

  expect(changes).toContain("removed package demo's system setup, Demo Browser from the distribution, from .office/mise/demo.toml: its system setting is off; what it installed stays on the machine");
  expect(fragment()).not.toContain("bootstrap");
  expect(fragment()).toContain('[tasks."demo:install"]');
  expect((await notes()).notes.some((note) => note.includes("Demo Browser"))).toBe(false);
});

test("it applies only on the platforms the block names, and a platform without -wsl is no WSL machine", async () => {
  demo();
  // Sync and check decide alike (systemState), so one sync stands for each platform it doesn't name.
  process.env[systemPlatformVariable] = "ubuntu-24.04-amd64";
  mode("    settings:\n      host: false\n      system: true\n");
  await sync(await readOffice(office));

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
  await sync(await readOffice(office));

  expect(fragment()).toContain("[bootstrap.packages]");
});

const selectBrowser = (settings: string) => write(join(office, "office.yaml"), `name: t\nopencode:\n  mode: host\n  url: http://127.0.0.1:49999\npackages:\n  - name: browser\n${settings}`);
const browserFragment = () => readFileSync(join(office, ".office/mise/browser.toml"), "utf8");

test("the built-in browser package leaves agent-browser's own Chromium alone by default, and with system_chrome sets up Google Chrome from apt", async () => {
  selectBrowser("");
  await run(grantConsent(await readOffice(office), ""));
  await sync(await readOffice(office));

  expect(browserFragment()).not.toContain("bootstrap");
  expect(browserFragment()).toContain('[tasks."browser:install"]');
  expect(readFileSync(hostFolders().envFile, "utf8")).not.toContain("AGENT_BROWSER_EXECUTABLE_PATH");

  selectBrowser("    settings:\n      browse: false\n      system_chrome: true\n");
  await sync(await readOffice(office));

  const fragmentText = browserFragment();

  expect(fragmentText).not.toContain('[tasks."browser:install"]');
  expect(fragmentText).toContain('office_package_browser = "{{ config_source | canonicalize | dirname }}/../../.office/packages/browser"\n');
  expect(fragmentText).toContain(String.raw`run = "bash \"{{ vars.office_package_browser }}/scripts/google-chrome-apt-source.sh\""`);

  for (const name of ["google-chrome-stable", "libnss3-tools", "fonts-noto-color-emoji", "fonts-noto-cjk", "unattended-upgrades"]) {
    expect(fragmentText).toContain(`"apt:${name}" = "latest"`);
  }

  expect(fragmentText).toContain('"origin=Google LLC,label=Google,codename=stable,site=dl.google.com";');
  expect(readFileSync(hostFolders().envFile, "utf8")).toContain("export AGENT_BROWSER_EXECUTABLE_PATH='/usr/bin/google-chrome-stable'\n");
  expect((await run(readAppliedSettings(office, "browser")))).toMatchObject({ browse: false, system_chrome: true });
});
