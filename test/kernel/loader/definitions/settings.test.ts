import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { readAppliedSettings } from "../../../../sdk/applied-settings.ts";
import { publishAppliedSettings } from "../../../../src/applied-settings.ts";
import { expectOfficeError, failureOf, run } from "../../../support/effect.ts";
import { declarations } from "./declarations.fixture.ts";

const nested = `{ settings: Schema.Struct({
  port: Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(4566))),
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  roles: Schema.optionalKey(Schema.Struct({ review: Schema.optionalKey(Schema.Array(Schema.Literals(["fast", "deep"]))) })),
}) }`;

test("applied settings contain decoded defaults and nested owner values, while the selected inputs stay encoded", async () => {
  using p = declarations();
  p.pkg("demo", nested);
  p.pkg("shared", `{ settings: Schema.Struct({
    title: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("Shared"))),
    url: Schema.String,
    count: Schema.NumberFromString,
  }) }`);
  const demo = { port: 4600, roles: { review: ["fast", "deep"] } };
  const shared = { url: "https://example.org", count: "7" };
  p.select({ name: "demo", settings: demo }, { name: "shared", settings: shared });
  const { office, gather, selection } = await run(p.gather);
  expect(selection.packages.at(-1)?.input).toEqual(shared);
  await run(publishAppliedSettings(office, gather.inventory.installed));
  expect(await run(readAppliedSettings(p.dir, "demo"))).toEqual({ ...demo, enabled: true });
  expect(await run(readAppliedSettings(p.dir, "shared"))).toEqual({ ...shared, count: 7, title: "Shared" });
});

for (const [settings, issues] of [
  [{ roles: { review: ["other"] } }, ["roles", "review", "[0]", "fast", "deep"]],
  [{ port: "4600" }, ["port", "number"]],
  [{ colour: "blue" }, ["colour"]],
  [{ roles: { other: true } }, ["roles", "other"]],
] as const) {
  test(`typed selection reports the settings path for ${JSON.stringify(settings)}`, async () => {
    using p = declarations();
    p.pkg("demo", nested);
    p.select({ name: "demo", settings });
    const { message } = await failureOf(p.gather);
    expect(message).toContain("demo");
    for (const issue of issues) {
      expect(message).toContain(issue);
    }
  });
}

test("a declaration without settings takes no argument, including an empty object", async () => {
  using p = declarations();
  p.pkg("demo", "{}");
  p.select({ name: "demo", settings: {} });
  expectOfficeError(await failureOf(p.gather), "takes no arguments");
});

for (const schema of ['{ type: "object" }', "Schema.String", "null"]) {
  test(`a malformed schema blocks selection: ${schema}`, async () => {
    using p = declarations();
    const marker = join(p.dir, "started");
    p.pkg("first", `{ setup: () => Effect.sync(() => writeFileSync(${JSON.stringify(marker)}, "setup")) }`, 'import { writeFileSync } from "node:fs";');
    p.pkg("demo", `{ settings: ${schema} }`);
    p.select("first", "demo");
    const error = await failureOf(p.gather);
    expectOfficeError(error, "demo");
    expect(error.message).toContain("settings must be a Schema.Struct from effect");
    expect(existsSync(marker)).toBe(false);
  });
}
