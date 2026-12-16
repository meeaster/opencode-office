// Which offices the systemd package makes need machine consent and a host environment: an entry
// in its user units registry does; the package alone, or timers alone, don't.
import { expect, test } from "bun:test";
import { join } from "node:path";

import { machineFixture, write } from "../../../test/support/machine.fixture.ts";
import { Effect } from "effect";
import { failureOf, run } from "../../../test/support/effect.ts";
import { readUnit, unitMise, unitPackage, unitProject, writeUnit } from "../../../test/support/typed-unit.ts";
import { machineUse } from "../../../src/features/machine/plan.ts";

const fixture = machineFixture();

/** An office `notes` whose program is `program`, with the packages it imports. */
function office(root: string, program: string, imports = "") {
  delete require.cache[join(root, "office.ts")];
  write(join(root, "office.ts"), `
    import { Effect } from "effect";
    import { Office } from "@office/core";
    ${imports}
    export default Office.define({ name: "notes", state: "../state" }, Effect.gen(function* () { ${program} }));
  `);
}

test("the package alone, and an office whose only use of it is timers, need no machine; a user unit does", async () => {
  const { office: root } = fixture;
  writeUnit(root);

  office(root, "yield* Office.Systemd();");
  const alone = await readUnit(root);
  expect(alone.gather.hostEnvironment).toBe(false);
  expect(await run(machineUse(alone.office, alone.gather))).toBe("none");

  write(join(root, "jobs/digest.sh"), "true\n");
  office(root, 'yield* Office.Systemd(); yield* Office.Cron({ jobs: { digest: { schedule: "15 6 * * *", script: "jobs/digest.sh" } } });');
  const timers = await readUnit(root);
  expect(timers.gather.hostEnvironment).toBe(false);
  expect(await run(machineUse(timers.office, timers.gather))).toBe("none");

  unitPackage(root, "worker", '{ setup: ctx => systemd.userUnits.add(ctx, { id: "worker", render: () => "[Service]\\nExecStart=/bin/true\\n" }) }', 'import { systemd } from "@office/core/systemd/handles";', ["systemd"]);
  office(root, "yield* Office.Systemd(); yield* Worker();", 'import Worker from "./packages/worker/index.ts";');
  const unit = await readUnit(root);
  expect(unit.gather.hostEnvironment).toBe(true);
  expect(await run(machineUse(unit.office, unit.gather))).toBe("wanted");
});

test("cron without the package that runs its timers is refused by name", async () => {
  const { office: root } = fixture;
  writeUnit(root);
  office(root, "yield* Office.Cron();");
  expect((await failureOf(unitProject(root).pipe(Effect.provide(unitMise(root))))).message).toContain("cron requires systemd");
});
