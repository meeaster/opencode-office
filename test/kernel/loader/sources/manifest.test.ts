import { expect, test } from "bun:test";
import { symlinkSync } from "node:fs";
import { expectOfficeError, failureOf, run } from "../../../support/effect.ts";
import { project } from "../publication/project.fixture.ts";

test("the declaration owns its description, required edges and optional module paths", async () => {
  using p = project();
  p.demo("", 'requires: ["tools"], integrations: { executor: "./adapters/apps.ts" }');
  p.write("packages/local/demo/adapters/apps.ts", 'throw new Error("unselected provider");');
  const { selection, gather } = await run(p.gather);
  expect(selection.packages.at(-1)?.metadata).toEqual({
    id: "demo", description: "Example", requires: ["tools"], integrations: { executor: "./adapters/apps.ts" },
  });
  expect(gather.packages.at(-1)?.active).toEqual([]);
});

for (const [metadata, error] of [
  ['requires: ["absent"]', "demo requires absent"],
  ['requires: ["@office/tools"]', "requires"],
  ['requires: ["tools", "tools"]', "requires"],
  ['integrations: { cron: "../other.ts" }', "expected a ./file"],
  ['integrations: { cron: "./nested/../other.ts" }', "expected a ./file"],
  ['integrations: { cron: "./missing.ts" }', "missing.ts"],
  ['integrations: { cron: "./index.ts" }', "Package.integration"],
  ['integrations: { cron: "./node_modules/foreign.ts" }', "must be a file inside"],
  ['access: "./access.ts?other"', "expected a ./file"],
]) {
  test(`admission rejects invalid declaration: ${metadata}`, async () => {
    using p = project();
    p.demo("", metadata);
    expectOfficeError(await failureOf(p.gather), error);
  });
}

test("a linked adapter cannot load outside the declaring package, even for an inactive provider", async () => {
  using p = project();
  p.demo("", 'integrations: { executor: "./adapter.ts" }');
  p.write("packages/local/other.ts", 'throw new Error("outside adapter loaded");');
  symlinkSync("../other.ts", p.path("packages/local/demo/adapter.ts"));
  expectOfficeError(await failureOf(p.gather), "demo: ./adapter.ts must be a file inside");
});

test("two declarations cannot own overlapping delivery trees", async () => {
  using p = project("yield* Demo(); yield* Nested();", "", 'import { Nested } from "./packages/local/demo/nested/index.ts";');
  p.write("packages/local/demo/nested/index.ts", `
    import { Package } from "@office/core/sdk";
    export const Nested = Package.declare(import.meta.url, { id: "nested", description: "Nested" }, Package.define({}));
  `);
  expectOfficeError(await failureOf(p.gather), "package folders overlap: demo");
});
