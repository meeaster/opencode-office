import { expect, test } from "bun:test";
import { expectOfficeError, failureOf, run } from "../../../support/effect.ts";
import { project } from "../publication/project.fixture.ts";

test("source identity follows the installed collection, regardless of a shadow folder or workspace name", async () => {
  using p = project();
  p.write("packages/office/index.ts", 'throw new Error("shadow package ran");');
  const { gather, origins } = await run(p.gather);
  expect(gather.packages.filter(item => item.entry.name === "office").map(item => item.kind)).toEqual(["built-in"]);
  expect(origins.find(origin => origin.module.startsWith("packages/office/"))).toMatchObject({
    collection: "@office/core", revision: "a".repeat(40),
  });
  expect(gather.packages.at(-1)).toMatchObject({ kind: "local", dir: p.path("packages/local/demo") });
  expect(origins.at(-1)).toEqual({ collection: "@test/local", module: "demo/index.ts", revision: undefined });
});

test("a local declaration cannot claim a slot already selected by Standard", async () => {
  using p = project();
  p.write("packages/local/demo/index.ts", p.read("packages/local/demo/index.ts").replace('id: "demo"', 'id: "office"'));
  expectOfficeError(await failureOf(p.gather), "duplicate selection of office");
});
