import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { installedPackages } from "../../../../src/loader/definitions/inventory.ts";
import { requiredPackages } from "../../../../src/loader/sources/selection.ts";
import { publishAppliedSettings } from "../../../../src/applied-settings.ts";
import { readAppliedSettings } from "../../../../sdk/applied-settings.ts";
import { definitionText, settingsSchema, writePackage } from "../../../support/test-package.ts";
import { run } from "../../../support/effect.ts";
import { readOffice } from "../../../support/office.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "office-packages-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

/** The office's package named `name`, read with its settings. */
async function read(office: string, name: string) {
  const loaded = await readOffice(office);
  // The fixtures exercise one package; the required packages aren't part of this inventory.
  const skip = new Set(requiredPackages.filter(required => required !== name));
  const inventory = await run(installedPackages(loaded, skip));
  const item = inventory.installed.find(candidate => candidate.entry.name === name);

  if (item) {
    return { loaded, result: { ok: true as const, value: item } };
  }

  const errors = inventory.problems.filter(problem => problem.packages.includes(name)).map(problem => problem.message);
  const settings = inventory.invalidSettings.filter(problem => problem.packages.includes(name)).map(problem => problem.message);

  return { loaded, result: { ok: false as const, errors, settings } };
}

test("settings are one Schema.Struct, decoded with its defaults applied: types, unknown and required settings, nested fields, and none when undeclared", async () => {
  const path = join(dir, "packages/demo/office.ts");

  const define = (body: string) => {
    delete require.cache[path];
    writePackage(path, definitionText(body));
  };

  const config = (settings: string) => write(join(dir, "office.yaml"), `name: t\nopencode: { mode: host, url: http://127.0.0.1:49374 }\npackages:\n  - name: demo\n    settings: ${settings}\n`);

  const errors = async (settings: string) => {
    config(settings);
    const { result } = await read(dir, "demo");

    return result.ok ? [] : result.errors;
  };

  const nested = `{ settings: Schema.Struct({
    port: Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(4566))),
    enabled: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
    roles: Schema.optionalKey(Schema.Struct({ review: Schema.optionalKey(Schema.Array(Schema.Literals(["fast", "deep"]))) })),
  }) }`;

  define(nested);
  config("{ port: 4600, roles: { review: [fast, deep] } }");

  const { loaded, result } = await read(dir, "demo");

  if (!result.ok) {
    throw new Error(result.errors.join("\n"));
  }

  await run(publishAppliedSettings(loaded, [result.value]));
  expect(await run(readAppliedSettings(dir, "demo"))).toEqual({ port: 4600, enabled: true, roles: { review: ["fast", "deep"] } });
  expect(await errors("{ roles: { review: [other] } }")).toEqual(['packages.demo.settings.roles.review.0: Expected "fast" | "deep"']);
  // A quoted port is text, not a number.
  expect(await errors('{ port: "4600" }')).toEqual(["packages.demo.settings.port: Expected number"]);
  expect(await errors("{ colour: blue }")).toEqual(["packages.demo.settings.colour: the package declares no such setting; remove it from office.yaml"]);

  define(`{ settings: ${settingsSchema({ title: "Shared" }, { url: "string" })} }`);
  expect(await errors("{}")).toEqual(["packages.demo.settings.url: is required; add it to office.yaml"]);
  expect(await errors("{ url: https://example.com/site }")).toEqual([]);
  expect((await read(dir, "demo")).result).toMatchObject({ ok: true, value: { settings: { url: "https://example.com/site", title: "Shared" } } });

  // A package that declares no settings accepts none.
  define("{}");
  expect(await errors("{ label: x }")).toEqual(["packages.demo.settings.label: the package declares no such setting; remove it from office.yaml"]);

  // Settings that aren't a Schema.Struct name the file; a removed key is an unknown one.
  const struct = "must be a Schema.Struct from effect";

  define('{ settings: { type: "object" } }');
  expect(await errors("{}")).toEqual([`packages/demo/office.ts: settings: ${struct}`]);
  define("{ settings: Schema.String }");
  expect(await errors("{}")).toEqual([`packages/demo/office.ts: settings: ${struct}`]);
  define("{ settings: null }");
  expect((await read(dir, "demo")).result).toMatchObject({ ok: false, errors: [`packages/demo/office.ts: settings: ${struct}`], settings: [`packages/demo/office.ts: settings: ${struct}`] });
  define('{ settings_schema: Schema.Struct({}) }');
  expect(await errors("{}")).toEqual([expect.stringContaining("packages/demo/office.ts: settings_schema: must be a mapping of ")]);
});
