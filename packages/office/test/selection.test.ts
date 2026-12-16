import { expect, test } from "bun:test";
import { cron } from "@office/core/cron/handles";
import { opencode } from "@office/core/opencode/handles";
import { declarations } from "../../../test/kernel/loader/definitions/declarations.fixture.ts";
import { run } from "../../../test/support/effect.ts";

test.each([false, true])("office gathers its upgrade-tools job independently of OpenCode (selected: %p)", async selected => {
  using project = declarations();
  project.select();
  project.write("office.ts", `
    import { Effect } from "effect";
    import { Office } from "@office/core";
    export default Office.define({ name: "studio" }, Effect.gen(function* () {
      yield* Office.Tools();
      yield* Office.Cron();
      yield* Office.Systemd();
      yield* Office.Workspace();
      ${selected ? "yield* Office.MiseIntegration(); yield* Office.OpenCode();" : ""}
    }));
  `);
  const { gather } = await run(project.gather);
  expect(gather.entries(cron.jobs).filter(row => row.owner === "office").map(row => row.value.name)).toEqual(["upgrade-tools"]);
  expect(gather.entries(opencode.plugins).filter(row => row.owner === "office").map(row => row.value.directory)).toEqual(selected ? ["plugin"] : []);
});
