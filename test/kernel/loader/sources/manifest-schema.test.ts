import { expect, test } from "bun:test";
import { Data, Result, Schema } from "effect";

import { schemaSettings } from "../../../../src/loader/definitions/settings.ts";
import { EffectSettings, MalformedSettings, parseManifest } from "../../../../src/loader/sources/manifest-schema.ts";

test("removed definition fields fail with the usual unknown-key error", () => {
  for (const key of ["tools", "system"]) {
    expect(parseManifest("demo", { [key]: {} })).toMatchObject(Result.fail([expect.stringContaining(`${key}: must be a mapping of`)]));
  }

  expect(parseManifest("demo", { session: () => "text" })).toMatchObject(Result.fail([expect.stringContaining("session: must be a mapping of")]));

  for (const key of ["tools", "install", "services", "setting"]) {
    expect(parseManifest("demo", { host: { path: ["bin"], [key]: {} } })).toEqual(Result.fail([`host.${key}: must be a mapping of the fields this schema knows`]));
  }
});

test("a secret can't share a variable with a setting the schema declares, set in office.yaml or not", () => {
  const read = parseManifest("demo", { settings: new EffectSettings(Schema.Struct({ key: Schema.optionalKey(Schema.String) })), secrets: { DEMO_KEY: { generate: "hex", bytes: 16 } } });

  expect(read).toEqual(Result.fail(["secrets: DEMO_KEY is also the variable of the setting key"]));
});

// Another module's class with the same tag, such as a second copy of this one, is a look-alike.
class LookAlike extends Data.TaggedClass("EffectSettings")<{ readonly properties: object }> {}

test.each([null, new LookAlike({ properties: {} })])("malformed settings (%p) leave commands readable and are rejected when validating settings", (settings) => {
  const read = parseManifest("demo", {
    settings,
    commands: { hello: { summary: "Say hello", result: () => "hello" } },
  });

  if (Result.isFailure(read)) {
    throw new Error(read.failure.join("\n"));
  }

  expect(read.success.commands.hello?.result).toBeFunction();
  expect(read.success.settings).toBeInstanceOf(MalformedSettings);
  expect(schemaSettings({ entry: { name: "demo", settings: {}, source: undefined } }, read.success, "office.ts")).toEqual(Result.fail(["office.ts: settings: must be a Schema.Struct from effect"]));
});
