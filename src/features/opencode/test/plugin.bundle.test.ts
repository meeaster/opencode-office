import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Version } from "effect";
import { devDependencies } from "../../../../test/plugin-host/package.json";
import { failureOf, run } from "../../../../test/support/effect.ts";
import { importPlugin } from "../../../../test/support/plugin-office.fixture.ts";
import { writeSdk } from "../../../loader/installed/links.ts";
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

/** A published set at `office` with package `a`, whose plugin imports the SDK, package `b`'s export and a file outside its folder. */
async function pulledSet(office: string, plugin: string) {
  const set = join(office, ".office");

  await run(writeSdk(set));
  write(join(set, "packages/b/package.json"), JSON.stringify({ name: "@office/b", exports: { "./lib": "./lib.ts" } }));
  write(join(set, "packages/b/lib.ts"), 'export const lib = "from b";\n');
  symlinkSync("../../packages/b", join(set, "node_modules/@office/b"));
  write(join(set, "packages/a/route.ts"), 'export const route = "outside the plugin folder";\n');
  write(join(set, "packages/a/plugin/index.ts"), plugin);

  return join(set, "packages/a/plugin");
}

const plugin = `import { readFileSync } from "node:fs";
import { Plugin } from "@opencode/plugin/effect";
import { Effect, Version } from "effect";
import { officeRootAt } from "@office/sdk/applied-settings";
import { lib } from "@office/b/lib";
import { route } from "../route.ts";

export const parts = [lib, route, typeof readFileSync, typeof officeRootAt, Version.getCurrentVersion()];
export default Plugin.define({ id: "a", effect: () => Effect.void });
`;

test("a pulled plugin bundles the SDK, another package's export and a file outside its folder, and leaves out what OpenCode supplies", async () => {
  const office = join(sandbox, "office");
  const folder = await pulledSet(office, plugin);

  write(join(folder, "rpc.ts"), "export const Rpc = { name: \"a\" };\n");
  const { files, record } = await run(bundlePackagePlugin(office, "a", folder));

  expect([...files.keys()]).toEqual(["index.js", "rpc.js"]);
  const index = files.get("index.js") ?? "";

  expect(new Set([...index.matchAll(/ from "([^"]+)";/g)].map(match => match[1]))).toEqual(new Set(["@opencode/plugin/effect", "effect", "fs", "path"]));
  expect(index).not.toContain(sandbox);
  expect(record.entries).toEqual([".office/packages/a/plugin/index.ts", ".office/packages/a/plugin/rpc.ts"]);
  expect(Object.keys(record.inputs)).toEqual(expect.arrayContaining([".office/node_modules/@office/sdk/applied-settings.ts", ".office/packages/a/route.ts", ".office/packages/b/lib.ts"]));

  const delivered = join(office, ".opencode/plugins/a");

  write(join(delivered, "index.js"), index);
  // Evaluated with only effect and @opencode/plugin supplied, as OpenCode supplies them.
  expect((await importPlugin(join(delivered, "index.js"))).id).toBe("a");
  expect(Version.getCurrentVersion()).toBe(devDependencies.effect);
  expect((await import(join(delivered, "index.js"))).parts).toEqual(["from b", "outside the plugin folder", "function", "function", devDependencies.effect]);
});

test("the same sources bundle to the same bytes in offices at different paths", async () => {
  const one = join(sandbox, "one");
  const two = join(sandbox, "deeper/still/two");
  const first = await run(bundlePackagePlugin(one, "a", await pulledSet(one, plugin)));
  const second = await run(bundlePackagePlugin(two, "a", await pulledSet(two, plugin)));

  expect(second.files).toEqual(first.files);
  expect(second.record).toEqual(first.record);
});

test("bundling runs none of the package's code: a macro is refused, and its bunfig.toml and environment don't apply", async () => {
  const office = join(sandbox, "office");
  const ran = join(sandbox, "ran");
  const leaves = `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(ran)}, "ran");\nexport const value = () => 1;\n`;
  const folder = await pulledSet(office, `import { value } from "./macro.ts" with { type: "macro" };\nexport default value();\n`);

  write(join(folder, "macro.ts"), leaves);
  write(join(folder, "preload.ts"), leaves);

  for (const at of [folder, dirname(folder), office]) {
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
  const folder = await pulledSet(office, 'import { gone } from "not-installed";\nimport { missing } from "../missing.ts";\nexport default [gone, missing];\n');
  const failure = await failureOf(bundlePackagePlugin(office, "a", folder));

  expect(failure._tag).toBe("PluginBundleError");
  expect(failure.message).toBe('.office/packages/a/plugin/index.ts imports "not-installed", which resolves to nothing; .office/packages/a/plugin/index.ts imports "../missing.ts", which resolves to nothing');
});

test("a bundle's record stays current until an input changes, and a delivered file that differs from it is found", async () => {
  const office = join(sandbox, "office");
  const folder = await pulledSet(office, plugin);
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

  write(join(office, ".office/packages/b/lib.ts"), 'export const lib = "changed";\n');
  expect(await run(recordCurrent(office, folder, record))).toBe(false);
  expect(await run(recordCurrent(office, folder, { ...record, build: "another office" }))).toBe(false);
});
