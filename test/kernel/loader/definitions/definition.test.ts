import { expect, test } from "bun:test";
import { expectOfficeError, failureOf, run } from "../../../support/effect.ts";
import { declarations } from "./declarations.fixture.ts";

test("the declaration's module, not its importing barrel, owns the package namespace and files", async () => {
  using p = declarations();
  p.select("notes");
  p.write("packages/notes/index.ts", 'export { Notes as default } from "./src/definition.ts";');
  p.write("packages/notes/src/definition.ts", `
    import { Package } from "@office/core/sdk";
    export const Notes = Package.declare(import.meta.url, { id: "notes", description: "Notes" }, Package.define({}));
  `);
  const { origins, gather } = await run(p.gather);
  expect(origins.at(-1)).toMatchObject({ collection: "@test/local", module: "notes/src/definition.ts" });
  expect(gather.packages.at(-1)).toMatchObject({ dir: p.dir + "/packages/notes/src", manifest: { namespace: "notes" } });
});

for (const [module, reason] of [
  ['throw new Error("bad notes import"); export default () => {};', "bad notes import"],
  ['import { Package } from "@office/core/sdk"; export default Package.declare(import.meta.url, { id: "notes", description: "Notes" }, {});', "requires a Package.define"],
  [`import { Package } from "@office/core/sdk";
    export const Extra = 1;
    export default Package.declare(import.meta.url, { id: "notes", description: "Notes" }, Package.define({}));`, "expected one Package.declare export"],
]) {
  test(`admission refuses an unreadable or foreign definition: ${reason}`, async () => {
    using p = declarations();
    p.select("notes");
    p.write("packages/notes/index.ts", module);
    expectOfficeError(await failureOf(p.gather), reason);
  });
}

for (const [body, field] of [
  ['{ setup: "handler.ts" }', "setup"],
  ['{ name: "notes" }', "name"],
  ['{ description: "Notes" }', "description"],
  ['{ integrations: { skills: { requested: () => true } } }', "integrations"],
  ['{ integrations: { skills: { enabledByDefault: true } } }', "integrations"],
  ["{ executor_app: {} }", "executor_app"],
  ["{ settings_schema: Schema.Struct({}) }", "settings_schema"],
]) {
  test(`invalid definition names the declaring file and field: ${body}`, async () => {
    using p = declarations();
    p.pkg("notes", body);
    p.select("notes");
    expectOfficeError(await failureOf(p.gather), `packages/notes/index.ts: ${field}:`);
  });
}
