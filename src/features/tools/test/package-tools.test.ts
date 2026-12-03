import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";


import { withVersion } from "../../../commands/upgrade.ts";
import { syncLines as sync } from "../../../../test/support/sync.fixture.ts";
import { gatherPackages } from "../../../gather.ts";
import { hostLayout } from "../sfw.ts";
import { globalConfD } from "../../mise-integration/machine-files.ts";
import { grantConsent } from "../../machine/record.ts";
import { hostFolders } from "../../../../test/support/machine-folders.ts";
import { toolPins } from "../../mise-integration/mise-toml.ts";
import { fragmentNotes, machineFiles, orphanFragments, strayFragments } from "../../mise-integration/delivery.ts";
import { compareToolVersions } from "../versions.ts";
import { definitionText, pluginDefinition, settingsSchema, sharedToolsLock, writePackage } from "../../../../test/support/test-package.ts";
import { projectionPath } from "../applied.ts";
import { admitTools } from "../admission.ts";
import { run, run as runEffect } from "../../../../test/support/effect.ts";
import { readOffice } from "../../../../test/support/office.ts";

let dir: string;

let office: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "office-package-tools-"));
  office = join(dir, "office");
  // The office's sync then finds the office package's shared tools recorded.
  mkdirSync(office);
  writeFileSync(join(office, "office.lock"), sharedToolsLock());
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

const fragment = () => join(office, ".office/mise/demo.toml");

/** The office's packages as one gathering loads them, with the claims their setups made. */
async function loaded() {
  const config = await readOffice(office);

  return { config, installed: (await run(gatherPackages(config, { machine: true }))).packages };
}

/** What `office check` says of `name`'s tools. */
async function notes(name = "demo") {
  const { config, installed } = await loaded();
  const item = installed.find((candidate) => candidate.entry.name === name);

  if (item === undefined) {
    throw new Error(`${name} isn't installed`);
  }

  return run(fragmentNotes(config, item));
}

test("versions order SemVer-like, and office doesn't guess one it can't read", () => {
  expect(compareToolVersions("1.10.0", "1.9.0")).toBe(1);
  expect(compareToolVersions("v2.104.0", "2.105.0")).toBe(-1);
  expect(compareToolVersions("1.2", "1.2.1")).toBe(-1);
  expect(compareToolVersions("1.2.0", "1.2.0+build.5")).toBe(0);
  expect(compareToolVersions("1.2.0-rc.1", "1.2.0")).toBe(-1);
  expect(compareToolVersions("1.2.0-rc.10", "1.2.0-rc.9")).toBe(1);
  expect(compareToolVersions("1.2.0-alpha", "1.2.0-beta")).toBe(-1);
  expect(compareToolVersions("7.1.0-beta.tsrs10", "7.1.0-beta.tsrs9")).toBe(1);
  expect(compareToolVersions("7.1.0-beta.tsrs9", "7.1.0-beta.tsrs6")).toBe(1);
  expect(compareToolVersions("7.1.0-beta.tsrs6", "7.1.0-beta")).toBe(1);
  expect(compareToolVersions("1.0.0-beta2", "1.0.0-alpha10")).toBe(1);
  // A total order: a suffix after the number orders after the number alone.
  expect(compareToolVersions("1.0.0-tsrs10-hotfix", "1.0.0-tsrs10")).toBe(1);
  expect(compareToolVersions("1.0.0-tsrs10-hotfix", "1.0.0-tsrs9")).toBe(1);
  expect(compareToolVersions("1.0.0-1", "1.0.0-a")).toBe(-1);
  expect(compareToolVersions("latest", "1.0.0")).toBeUndefined();
  expect(compareToolVersions("1.0.0", "lts")).toBeUndefined();
});

test("upgrade-tools' line edit keeps a line's comment", () => {
  expect(withVersion('"bun" = "1.4.4" # browser, shell', "1.4.5")).toBe('"bun" = "1.4.5" # browser, shell');
});

test("sync deletes the fragment of a package office.yaml no longer lists, and leaves a file it didn't write, which check reports", async () => {
  mode();
  installDemo();
  write(join(office, ".office/mise/own.toml"), '[tools]\njq = "1.7.1"\n');
  write(join(office, "machine.toml"), '[tools]\njq = "1.7.1"\n');
  await sync(await readOffice(office));

  expect((await run(machineFiles(await readOffice(office)))).map((path) => path.slice(office.length + 1))).toEqual([".office/mise/demo.toml", "machine.toml"]);
  expect(await run(strayFragments(await readOffice(office)))).toEqual([".office/mise/own.toml isn't a fragment office sync wrote, and .office/ is the tool's, so nothing links it; move its tools to machine.toml"]);

  write(join(office, "office.yaml"), "name: t\nopencode:\n  mode: host\n  url: http://127.0.0.1:49999\n");

  expect(await run(orphanFragments(await readOffice(office), ["office"]))).toEqual([".office/mise/demo.toml holds the mise setup of package demo, which office.yaml no longer lists (office sync deletes it)"]);

  const changes = await sync(await readOffice(office));

  expect(changes).toContain("deleted .office/mise/demo.toml, the mise setup of package demo, which office.yaml no longer lists");
  expect(existsSync(fragment())).toBe(false);
  expect(existsSync(join(office, ".office/mise/own.toml"))).toBe(true);
});

test("sync refuses to write a package's setup over a fragment it didn't write", async () => {
  mode();
  installDemo();
  write(fragment(), '[hooks]\npostinstall = "true"\n');

  expect(await sync(await readOffice(office))).toContain("FAILED package demo: .office/mise/demo.toml is not the fragment office sync writes for it, so its mise setup isn't written; rename that file");
  expect(readFileSync(fragment(), "utf8")).toBe('[hooks]\npostinstall = "true"\n');
});

function installDemo({ executable = true, ready = "~/.local/bin/demo" } = {}) {
  const install = { name: "install", description: "Demo", destination: ready, ready, script: "scripts/install.ts", executable };

  writePackage(join(office, "packages/demo/office.ts"), definitionText(`{
    settings: ${settingsSchema({ extra: true })},
    setup: ctx => ctx.settings.extra ? installs.add(ctx, ${JSON.stringify(install)}) : Effect.void,
  }`, 'const installs = Registry.define({ id: "mise-integration.installs", schema: Schema.Struct({}) });'));
  write(join(office, "packages/demo/scripts/install.ts"), "");
}

/** office.yaml listing demo with `settings`. */
function mode(settings = ""): void {
  write(join(office, "office.yaml"), `name: t\nopencode:\n  mode: host\n  url: http://127.0.0.1:49999\npackages:\n  - name: demo\n${settings}`);
}

/** An install section: its hook and task put the applied shared tools first on PATH. */
const section = async () => {
  const first = `PATH='${projectionPath(await readOffice(office))}':\\"$PATH\\" `;

  return `[hooks]
# Demo, in ~/.local/bin/demo: installed by mise install on this office's machine when it is missing; it updates itself.
postinstall = "test -x \\"$HOME/.local/bin/demo\\" || ${first}bun \\"{{ config_source | canonicalize | dirname }}/../../packages/demo/scripts/install.ts\\""

[tasks."demo:install"]
description = "Install or repair Demo in ~/.local/bin/demo"
env = { OFFICE_ROOT = "{{ config_source | canonicalize | dirname }}/../.." }
run = "${first}bun \\"$OFFICE_ROOT/packages/demo/scripts/install.ts\\""
`;
};

const setupHeader = `# The mise setup of package demo. office sync writes this file and rewrites it on every sync, so
# change nothing here. mise loads it through a global conf.d link, which office sync places, so
# it applies in every folder.
`;

test("a host install writes the hook and its task; check looks for what it creates", async () => {
  mode();
  installDemo();

  const home = process.env.HOME;

  process.env.HOME = join(dir, "home");

  try {
    const changes = await sync(await readOffice(office));

    expect(changes).toContain("wrote package demo's install of Demo to .office/mise/demo.toml: mise install installs it once, through the link (or mise run demo:install)");
    expect(readFileSync(fragment(), "utf8")).toBe(`${setupHeader}\n${await section()}`);
    expect(toolPins(readFileSync(fragment(), "utf8"))).toEqual([]);
    expect(await notes()).toEqual({ ok: false, notes: ["mise setup in .office/mise/demo.toml", "Demo is missing from ~/.local/bin/demo; office up installs it (or mise install, or mise run demo:install, once the office's tools are linked)"] });

    write(join(dir, "home/.local/bin/demo"), "");

    // The hook's test -x would run the script again, so check doesn't call it installed either.
    expect((await notes()).notes[1]).toBe("Demo is not an executable file in ~/.local/bin/demo; office up installs it (or mise install, or mise run demo:install, once the office's tools are linked)");

    chmodSync(join(dir, "home/.local/bin/demo"), 0o755);

    expect(await notes()).toEqual({ ok: true, notes: ["mise setup in .office/mise/demo.toml", "Demo installed in ~/.local/bin/demo; it updates itself"] });
    expect(await sync(await readOffice(office))).toEqual([expect.stringMatching(/^not linking /)]);
  } finally {
    process.env.HOME = home;
  }
});

test("an install with executable: false creates a regular file: the hook tests -f, and check accepts a file that isn't executable", async () => {
  mode();
  installDemo({ executable: false, ready: "~/.local/share/demo/init.zsh" });

  const home = process.env.HOME;

  process.env.HOME = join(dir, "home");

  try {
    await sync(await readOffice(office));

    const text = readFileSync(fragment(), "utf8");

    expect(text).toContain("# Demo, in ~/.local/share/demo/init.zsh: installed by mise install on this office's machine when it is missing; mise run demo:install repairs or updates it.\n");
    expect(text).toContain(String.raw`postinstall = "test -f \"$HOME/.local/share/demo/init.zsh\" || PATH=`);
    expect((await notes()).ok).toBe(false);

    // A folder in its place is no regular file, as test -f says too.
    mkdirSync(join(dir, "home/.local/share/demo/init.zsh"), { recursive: true });

    expect((await notes()).ok).toBe(false);

    rmSync(join(dir, "home/.local/share/demo/init.zsh"), { recursive: true });
    write(join(dir, "home/.local/share/demo/init.zsh"), "");

    expect(await notes()).toEqual({ ok: true, notes: ["mise setup in .office/mise/demo.toml", "Demo installed in ~/.local/share/demo/init.zsh; mise run demo:install repairs or updates it"] });
  } finally {
    process.env.HOME = home;
  }
});

test("turning the install off removes its fragment, and the folder it emptied", async () => {
  mode();
  installDemo();
  await sync(await readOffice(office));

  // Only the note that the office may not write outside its folder yet: nothing changed.
  expect(await sync(await readOffice(office))).toEqual([expect.stringMatching(/^not linking /)]);
  expect(readFileSync(fragment(), "utf8")).toBe(`${setupHeader}\n${await section()}`);

  mode("    settings:\n      extra: false\n");

  const changes = await sync(await readOffice(office));

  expect(changes).toContain("removed package demo's install of its host install from .office/mise/demo.toml: its setup no longer selects the install");
  expect(changes).toContain("deleted .office/mise/demo.toml, as package demo has no mise setup here");
  expect(existsSync(fragment())).toBe(false);
  expect(existsSync(join(office, ".office/mise"))).toBe(false);
  expect(await notes()).toEqual({ ok: true, notes: [] });
});

test("check reports a fragment sync would rewrite", async () => {
  mode();
  installDemo();
  await sync(await readOffice(office));
  writeFileSync(fragment(), readFileSync(fragment(), "utf8").replace("scripts/install.ts", "scripts/other.ts"));

  expect((await notes()).notes).toContain(".office/mise/demo.toml lacks or differs from the package's host install or system setup; office sync rewrites it");
  expect(await sync(await readOffice(office))).toContain("wrote package demo's install of Demo to .office/mise/demo.toml: mise install installs it once, through the link (or mise run demo:install)");
});

test("the built-ins require their shared tools, age with both executables, and Bun only for Browse", async () => {
  write(join(office, "office.yaml"), "name: t\nopencode: {mode: host, url: 'http://127.0.0.1:49999'}\npackages: [{name: browser}, {name: aws-emulator, settings: {source_reference: false}}]\n");
  expect((await sync(await readOffice(office), { scope: "packages" })).join("\n")).toContain(`not selecting releases of tool aqua:aws/aws-cli, npm:agent-browser, core:bun yet: Socket Firewall at ${hostLayout(hostFolders(), "").sfw} isn't the copy office installed`);

  const config = await readOffice(office);
  const demands = (await run(admitTools(config, (await run(gatherPackages(config, { machine: true }))).packages))).demands;

  expect([...demands.values()].map(demand => [demand.name, demand.floor, demand.bin, demand.consumers.map(consumer => consumer.package)])).toEqual([
    ["aqua:aws/aws-cli", "2.40.4", ["aws"], ["aws-emulator"]],
    ["npm:agent-browser", "0.43.0", ["agent-browser"], ["browser"]],
    ["core:bun", "1.4.4", ["bun"], ["browser"]],
    ["aqua:getsops/sops", "3.13.3", ["sops"], ["office"]],
    ["aqua:FiloSottile/age", "1.3.2", ["age", "age-keygen"], ["office"]],
    ["aqua:cli/cli", "2.104.0", ["gh"], ["office"]],
    ["aqua:pre-commit/pre-commit", "4.7.0", ["pre-commit"], ["office"]],
  ]);

  // Browse off: browser's Bun was its only reason, so no consumer raises a Bun floor.
  write(join(office, "office.yaml"), "name: t\nopencode: {mode: host, url: 'http://127.0.0.1:49999'}\npackages: [{name: browser, settings: {browse: false}}]\n");
  await sync(await readOffice(office), { scope: "packages" });
  expect((await run(admitTools(await readOffice(office), (await run(gatherPackages(await readOffice(office), { machine: true }))).packages))).demands.has("core:bun")).toBe(false);
});

test("exclusive install roots are independent of task and readiness names", async () => {
  const config = join(office, "office.yaml");

  const host = "name: t\nopencode: {mode: host, url: 'http://127.0.0.1:49999'}\n";
  const run = async () => sync(await readOffice(office), { scope: "packages" });

  for (const name of ["first", "second"]) {
    writePackage(join(office, `packages/${name}/office.ts`), definitionText(`{setup: ctx =>
      mise.installs.add(ctx, {name:"${name}", description:"Install", script:"run.ts", destination:"~/.local/share/release", ready:"~/.local/share/${name}.json", executable:false}),
    }`, `import { mise } from "@office/mise-integration";`), { dependencies: ["mise-integration"] });
    write(join(office, `packages/${name}/run.ts`), 'throw Error("setup must not execute me")');
  }

  // From source, a local package resolves its @office imports through the published set.
  write(config, `${host}packages: []\n`);
  await run();
  write(config, `${host}packages: [{name: first}]\n`);
  expect((await run()).join("\n")).not.toContain("FAILED");
  const first = join(office, ".office/mise/first.toml");
  const before = readFileSync(first, "utf8");
  expect(before).toContain('[tasks."first:first"]');
  write(config, `${host}packages: [{name: first}, {name: second}]\n`);
  expect((await run()).join("\n")).toContain("~/.local/share/release claimed by both package first and package second");
  expect(readFileSync(first, "utf8")).toBe(before);
  expect(existsSync(join(office, ".office/mise/second.toml"))).toBe(false);
});

test("a rejected candidate applies nothing: it keeps the machine record, the global link and a deselected package's plugin link", async () => {
  const config = join(office, "office.yaml");
  const writeConfig = (selected: string) => write(config, `name: test\nopencode: {mode: host, url: 'http://127.0.0.1:49999'}\npackages: [{name: browser}, {name: first}, {name: ${selected}}]\n`);

  const run = async () => sync(await readOffice(office), { scope: "packages" });

  for (const name of ["first", "second"]) {
    writePackage(join(office, `packages/${name}/office.ts`), definitionText(`{setup: c =>
      references.add(c, {name:"guide",url:"https://example.invalid/guide"}),
    }`, `import { references } from "@office/references";`), { dependencies: ["references"] });
  }

  writePackage(join(office, "packages/editor/office.ts"), pluginDefinition(), { dependencies: ["opencode"] });
  write(join(office, "packages/editor/plugin/index.ts"), "// fixture");
  writeConfig("editor");
  await runEffect(grantConsent(await readOffice(office), ""));
  expect((await run()).join("\n")).not.toContain("FAILED");
  const link = join(await runEffect(globalConfD()), "office-test-1-browser.toml");
  const plugin = join(office, ".opencode/plugins/editor");
  const generation = join(office, ".office/data/references/resolved.json");
  const before = readFileSync(generation);
  expect(readFileSync(link, "utf8")).toContain("postinstall =");
  expect(existsSync(plugin)).toBe(true);
  const installed = () => lstatSync(join(office, ".office/packages/office")).ino;
  const previousCopy = installed();
  const record = readFileSync(hostFolders().machineRecord);
  writeConfig("second");
  expect((await run()).join("\n")).toContain("claimed by both");
  expect(installed()).toBe(previousCopy);
  expect(readFileSync(generation)).toEqual(before);
  expect(readFileSync(hostFolders().machineRecord)).toEqual(record);
  expect(readFileSync(link, "utf8")).toContain("postinstall =");
  expect(readlinkSync(plugin)).toBe("../../packages/editor/plugin");
  // A partial fetch publishes, but while a selected package is unread the machine stays as it is.
  writePackage(join(office, "packages/second/office.ts"), definitionText("{}"));
  write(config, `${readFileSync(config, "utf8").replace("]\n", `, {name: gone, repo: ${join(dir, "absent")}, path: pkg, ref: main}]\n`)}`);
  const partial = (await run()).join("\n");
  expect(partial).toContain("FAILED .office/packages/gone");
  expect(partial).toContain("not reconciling any package's tools or machine files");
  expect(installed()).not.toBe(previousCopy);
  // OpenCode delivery of the packages that read goes on: the deselected plugin is withdrawn.
  expect(partial).toContain("unlinked .opencode/plugins/editor");
  expect(existsSync(plugin)).toBe(false);
  expect(readFileSync(hostFolders().machineRecord)).toEqual(record);
  expect(readFileSync(link, "utf8")).toContain("postinstall =");
  // Accepted with every package loaded, the deselected plugin stays withdrawn and the machine keeps the office's link.
  writeConfig("second");
  expect((await run()).join("\n")).not.toContain("FAILED");
  expect(existsSync(hostFolders().machineRecord)).toBe(true);
  expect(readFileSync(link, "utf8")).toContain("postinstall =");
  expect(existsSync(plugin)).toBe(false);
});
