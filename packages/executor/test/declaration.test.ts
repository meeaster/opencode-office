import { expect, test } from "bun:test";
import { Schema } from "effect";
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
  expect([...registered.registries.keys()]).toEqual(["executor.apps"]);
  expect(registered.additions.map(row => row.id)).toEqual(selected ? ["opencode.plugins"] : []);
});

test("owner_store stays in the office and outside managed folders", () => {
  for (const owner_store of ["../outside", "/absolute", "./secrets/other/../provided/login.json", ".office/login", "secrets/../.git/login"]) {
    expect(() => Schema.decodeUnknownSync(settingsSchema)({ owner_store })).toThrow();
  }
});
