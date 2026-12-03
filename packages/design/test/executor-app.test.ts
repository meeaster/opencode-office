import { expect, test } from "bun:test";
import { Schema } from "effect";
import { defaultOffSetting, EffectSettings, settingProperties } from "../../../src/loader/sources/manifest-schema.ts";
import { settings } from "../executor-app/package.ts";
import definition from "../office.ts";

const declared = definition.settings;

if (declared === undefined) {
  throw new Error("the design package declares its settings");
}

// `office apps deploy` replaces executor-app/package.ts with one generated from the office's
// resolved settings; the app is type-checked against the copy in the package, so it must hold the
// same settings with their defaults.
test("the app's package.ts holds every declared setting at its default", () => {
  expect(Schema.decodeUnknownSync(declared)({})).toEqual(settings);
});

test("the executor_app setting, which chooses the Executor route, is a boolean that is off by default", () => {
  const schema = new EffectSettings(declared);

  expect(Object.keys(settingProperties(schema))).toContain("executor_app");
  expect(defaultOffSetting(schema, "executor_app")).toBe(true);
});
