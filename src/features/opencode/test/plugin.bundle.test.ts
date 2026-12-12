import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Version } from "effect";
import { devDependencies } from "../../../../test/plugin-host/package.json";
import { failureOf, run } from "../../../../test/support/effect.ts";
import { importPlugin } from "../../../../test/support/plugin-office.fixture.ts";
import { toolPath } from "../../../tool.ts";
import { bundlePackagePlugin, deliveredDifferences, recordCurrent } from "../bundles.ts";

let sandbox: string;

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), "plugin-bundle-"));
});

afterEach(() => rmSync(sandbox, { recursive: true, force: true }));

function write(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  chmodSync(path, 0o644);
}

function project(office: string, entry: string) {
  const core = join(office, "node_modules/@office/core");
  mkdirSync(core, { recursive: true });
  cpSync(toolPath("package.json"), join(core, "package.json"));
  cpSync(toolPath("sdk"), join(core, "sdk"), { recursive: true });
  write(join(office, "package.json"), JSON.stringify({ private: true, office: { format: 1 } }));
  write(join(office, "packages/b/package.json"), JSON.stringify({ name: "@example/b", exports: { "./lib": "./lib.ts" } }));
  write(join(office, "packages/b/lib.ts"), 'export const lib = "from b";\n');
  mkdirSync(join(office, "node_modules/@example"));
  symlinkSync("../../packages/b", join(office, "node_modules/@example/b"));
  write(join(office, "packages/a/route.ts"), 'export const route = "outside the plugin folder";\n');
  write(join(office, "packages/a/plugin/index.ts"), entry);

  return join(office, "packages/a/plugin");
}

const plugin = `import { readFileSync } from "node:fs";
import { Plugin } from "@opencode/plugin/effect";
import { Effect, Version } from "effect";
import { officeRootAt } from "@office/core/sdk/applied-settings";
import { lib } from "@example/b/lib";
import { route } from "../route.ts";

export const parts = [lib, route, typeof readFileSync, typeof officeRootAt, Version.getCurrentVersion()];
export default Plugin.define({ id: "a", effect: () => Effect.void });
`;

test("a workspace plugin bundles the installed core SDK, another package's export and a file outside its folder, and leaves out what OpenCode supplies", async () => {
  const office = join(sandbox, "office");
  const folder = project(office, plugin);

  write(join(folder, "rpc.ts"), "export const Rpc = { name: \"a\" };\n");
  const { files, record } = await run(bundlePackagePlugin(office, "a", folder));

  expect([...files.keys()]).toEqual(["index.js", "rpc.js"]);
  const index = files.get("index.js") ?? "";

  const imports = [...index.matchAll(/ from "([^"]+)";/g)].map(match => match[1]);
  expect(new Set(imports.filter(name => !isBuiltin(name)))).toEqual(new Set(["@opencode/plugin/effect", "effect"]));
  expect(index).not.toContain(sandbox);
  expect(record.entries).toEqual(["packages/a/plugin/index.ts", "packages/a/plugin/rpc.ts"]);
  expect(Object.keys(record.inputs)).toEqual(expect.arrayContaining(["node_modules/@office/core/sdk/applied-settings.ts", "packages/a/route.ts", "packages/b/lib.ts"]));

  const delivered = join(office, ".opencode/plugins/a");

  write(join(delivered, "index.js"), index);
  rmSync(join(office, "node_modules"), { recursive: true });
  rmSync(join(office, "packages"), { recursive: true });
  // Evaluated with only effect and @opencode/plugin supplied, as OpenCode supplies them.
  expect((await importPlugin(join(delivered, "index.js"))).id).toBe("a");
  expect(Version.getCurrentVersion()).toBe(devDependencies.effect);
  expect((await import(join(delivered, "index.js"))).parts).toEqual(["from b", "outside the plugin folder", "function", "function", devDependencies.effect]);
});

test("the same sources bundle to the same bytes in offices at different paths", async () => {
  const one = join(sandbox, "one");
  const two = join(sandbox, "deeper/still/two");
  const first = await run(bundlePackagePlugin(one, "a", project(one, plugin)));
  const second = await run(bundlePackagePlugin(two, "a", project(two, plugin)));

  expect(second.files).toEqual(first.files);
  expect(second.record).toEqual(first.record);
});

test("bundling runs none of the package's code: a macro is refused, and its bunfig.toml and environment don't apply", async () => {
  const office = join(sandbox, "office");
  const ran = join(sandbox, "ran");
  const leaves = `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(ran)}, "ran");\nexport const value = () => 1;\n`;
  const folder = project(office, `import { value } from "./macro.ts" with { type: "macro" };\nexport default value();\n`);

  write(join(folder, "macro.ts"), leaves);

  for (const at of [folder, dirname(folder), office]) {
    write(join(at, "preload.ts"), leaves);
    write(join(at, "bunfig.toml"), 'preload = ["./preload.ts"]\n[build]\nplugins = ["./preload.ts"]\n');
  }
  const refused = await failureOf(bundlePackagePlugin(office, "a", folder));

  expect(refused.message).toContain("Macros are disabled");
  write(join(folder, "index.ts"), "export default process.env.HOME;\n");
  const { files } = await run(bundlePackagePlugin(office, "a", folder));

  expect(files.get("index.js")).toContain("process.env.HOME");
  expect(existsSync(ran)).toBe(false);
});

test("an import that resolves to nothing names the file and the import", async () => {
  const office = join(sandbox, "office");
  const folder = project(office, 'import { gone } from "not-installed";\nimport { missing } from "../missing.ts";\nexport default [gone, missing];\n');
  const failure = await failureOf(bundlePackagePlugin(office, "a", folder));

  expect(failure._tag).toBe("PluginBundleError");
  expect(failure.message).toBe('packages/a/plugin/index.ts imports "not-installed", which resolves to nothing; packages/a/plugin/index.ts imports "../missing.ts", which resolves to nothing');
});

test("a bundle's record stays current until an input changes, and a delivered file that differs from it is found", async () => {
  const office = join(sandbox, "office");
  const folder = project(office, plugin);
  const { files, record } = await run(bundlePackagePlugin(office, "a", folder));
  const delivered = join(office, ".opencode/plugins/a");

  for (const [file, text] of files) {
    write(join(delivered, file), text);
  }
  expect(await run(recordCurrent(office, folder, record))).toBe(true);
  expect(await run(deliveredDifferences(delivered, record.files))).toEqual([]);

  write(join(delivered, "index.js"), "// the owner's edit\n");
  write(join(delivered, "extra.js"), "");
  expect(await run(deliveredDifferences(delivered, record.files))).toEqual(["extra.js", "index.js"]);

  write(join(office, "packages/b/lib.ts"), 'export const lib = "changed";\n');
  expect(await run(recordCurrent(office, folder, record))).toBe(false);
  expect(await run(recordCurrent(office, folder, { ...record, build: "another office" }))).toBe(false);
});
