import { expect, test } from "bun:test";
import { Schema } from "effect";
import { executor } from "../handles.ts";
import { settingsSchema } from "../settings.ts";
import { declarations } from "../../../test/kernel/loader/definitions/declarations.fixture.ts";
import { writeUnit } from "../../../test/support/typed-unit.ts";

test.each([false, true])("Executor registers its apps independently of the OpenCode integration (selected: %p)", async selected => {
  using project = declarations();
  writeUnit(project.dir, {});
  project.write("office.ts", `
    import { Effect } from "effect";
    import { Office } from "@office/core";
    export default Office.define({ name: "studio" }, Effect.gen(function* () {
      ${selected ? "yield* Office.Standard();" : ""}
      yield* Office.Executor();
    }));
  `);
  const { failures, setUp } = await project.register();
  expect(failures).toEqual([]);
  const registered = setUp.find(item => item.name === "executor")!.registered;
  expect([...registered.registries.keys()]).toEqual(["executor.apps", "executor.generated-modules", "executor.account-links"]);
  expect(registered.additions.map(row => row.id)).toEqual(selected ? ["secrets.stores", "opencode.plugins"] : ["secrets.stores"]);
});

test("owner_store stays in the office and outside managed folders", () => {
  for (const owner_store of ["../outside", "/absolute", "./secrets/other/../provided/login.json", ".office/login", "secrets/../.git/login"]) {
    expect(() => Schema.decodeUnknownSync(settingsSchema)({ owner_store })).toThrow();
  }
});

const render = () => "";
const matchesLabel = () => true;

test("generated modules must name a normalized app source path and account rules must name an account", () => {
  const module = Schema.is(executor.generatedModules.schema);
  expect(module({ path: "src/office.ts", render })).toBe(true);
  for (const path of ["", "../office.ts", "/office.ts", "C:/office.ts", "./office.ts", "src//office.ts", "src/", String.raw`src\office.ts`, "package.json", "ui/public/office.ts"]) {
    expect(module({ path, render })).toBe(false);
  }
  const rule = Schema.is(executor.accountLinks.schema);
  expect(rule({ requirement: "demo-account", matchesLabel })).toBe(true);
  for (const requirement of ["", "../account", "a/b", "a?other"]) {
    expect(rule({ requirement, matchesLabel })).toBe(false);
  }
});
