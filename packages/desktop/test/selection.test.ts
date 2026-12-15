import { expect, test } from "bun:test";
import { systemd } from "@office/core/systemd/handles";
import { opencode } from "@office/core/opencode/handles";
import { declarations } from "../../../test/kernel/loader/definitions/declarations.fixture.ts";
import { run } from "../../../test/support/effect.ts";

test.each([false, true])("desktop gathers its api unit independently of OpenCode (selected: %p)", async selected => {
  using project = declarations();
  project.select();
  project.write("office.ts", `
    import { Effect } from "effect";
    import { Office } from "@office/core";
    export default Office.define({ name: "studio" }, Effect.gen(function* () {
      yield* Office.Tools();
      yield* Office.MiseIntegration();
      yield* Office.Systemd();
      yield* Office.Desktop();
      ${selected ? "yield* Office.Cron(); yield* Office.OpenCode();" : ""}
    }));
  `);
  const { gather } = await run(project.gather);
  expect(gather.entries(systemd.userUnits).filter(row => row.owner === "desktop").map(row => row.value.id)).toEqual(["api"]);
  expect(gather.entries(opencode.plugins).filter(row => row.owner === "desktop").map(row => row.value.directory)).toEqual(selected ? ["plugin"] : []);
});
