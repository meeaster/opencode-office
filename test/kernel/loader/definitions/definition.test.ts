import { Result } from "effect";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { installedDefinition } from "../../../../src/loader/definitions/inventory.ts";
import { definitionText, packageJsonText } from "../../../support/test-package.ts";
import { run } from "../../../support/effect.ts";

let root: string;

beforeEach(() => { root = mkdtempSync(join(tmpdir(), "office-definition-unit-")); });

afterEach(() => { rmSync(root, { recursive: true, force: true }); });

// Each case gets its own folder: Bun caches a required definition by path.
function folder(name: string, files: Record<string, string>) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });

  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  }

  return dir;
}

const valid = definitionText('{}');


function definition(name: string, files: Record<string, string>) {
  return run(installedDefinition({ dir: root }, {
    entry: { name, settings: {}, source: undefined },
    kind: "local",
    dir: folder(`packages/${name}`, files),
  }));
}

test("a definition loads from the path package.json names and must be the result of Package.define", async () => {
  // Reading a definition registers the executable's SDK itself. Neither
  // package.json has a description.
  expect(await definition("module", { "package.json": packageJsonText("module", "src/definition.ts"), "src/definition.ts": valid })).toMatchObject(Result.succeed({ file: "packages/module/src/definition.ts", manifest: { namespace: "module" } }));
  expect(await definition("plain", { "package.json": packageJsonText("plain"), "office.ts": 'export default {}' })).toEqual(Result.fail(["packages/plain/office.ts: the definition must be the result of Package.define from @office/sdk"]));
});

test("a definition that cannot be read names its file and reason, whatever went wrong", async () => {
  for (const [name, files, reason] of [
    ["thrown", { "package.json": packageJsonText("thrown"), "office.ts": 'throw new Error("bad notes import")' }, "packages/thrown/office.ts: bad notes import"],
    ["shape", { "package.json": packageJsonText("shape"), "office.ts": definitionText('{ setup: "handler.ts" }') }, "packages/shape/office.ts: setup:"],
    ["named", { "package.json": packageJsonText("named"), "office.ts": definitionText('{ name: "named" }') }, "packages/named/office.ts: name: must be a mapping of"],
    ["described", { "package.json": packageJsonText("described"), "office.ts": definitionText('{ description: "Notes" }') }, "packages/described/office.ts: description: must be a mapping of"],
    ["none", { "office.ts": valid }, "packages/none: no package.json; add a package.json with \"name\": \"@office/none\""],
  ] as const) {
    const read = await definition(name, files);

    expect(Result.isSuccess(read)).toBe(false);
    expect(Result.isSuccess(read) ? "" : read.failure.join("\n")).toContain(reason);
  }
});

test("a YAML definition fails naming the definition file", async () => {
  for (const file of ["package.yaml", "package.yml"]) {
    const name = file.endsWith("yaml") ? "yaml" : "yml";
    const read = await definition(name, { "package.json": packageJsonText(name, file), [file]: "namespace: notes\n" });

    expect(read).toMatchObject(Result.fail([expect.stringContaining(`packages/${name}/${file}:`)]));
  }
});

test("loading a definition lists the providers package.json maps without importing their modules; a definition still declaring an activation policy or an Executor app fails on the unknown key", async () => {
  const thrower = 'throw new Error("integration module imported")';

  const files = (name: string, body: string) => ({
    "package.json": JSON.stringify({ name: `@office/${name}`, office: { definition: "./office.ts", integrations: { "@office/skills": "./skills.ts" } } }),
    "office.ts": definitionText(body),
    "skills.ts": thrower,
  });

  expect(await definition("plain", files("plain", "{}"))).toMatchObject(Result.succeed({ integrations: [{ provider: "skills", module: "skills.ts" }] }));

  for (const [name, body, key] of [
    ["requested", '{ integrations: { "@office/skills": { requested: () => true } } }', "integrations"],
    ["by-default", '{ integrations: { "@office/skills": { enabledByDefault: true } } }', "integrations"],
    ["executor-app", "{ executor_app: {} }", "executor_app"],
  ] as const) {
    expect(await definition(name, files(name, body))).toMatchObject(Result.fail([expect.stringContaining(`packages/${name}/office.ts: ${key}: must be a mapping of`)]));
  }
});
