import { expect, test } from "bun:test";
import { declarations } from "../../../test/kernel/loader/definitions/declarations.fixture.ts";
import { writeUnit } from "../../../test/support/typed-unit.ts";

async function select(opencode: { executor_app?: boolean }, executor: boolean) {
  using project = declarations();
  writeUnit(project.dir, { standard: { opencode }, program: executor ? "yield* Office.Executor();" : "" });
  const { setUp, failures } = await project.register();
  const item = setUp.find(entry => entry.name === "opencode");

  return { apps: item?.registered.additions.filter(row => row.id === "executor.apps"), failures };
}

test("OpenCode offers its session app to Executor only on request", async () => {
  expect(await select({}, true)).toEqual({ apps: [], failures: [] });
  expect(await select({ executor_app: true }, true)).toEqual({
    apps: [{ id: "executor.apps", value: { directory: "executor-app" } }],
    failures: [],
  });
});

test("requesting the OpenCode app without Executor names the missing provider", async () => {
  const { failures } = await select({ executor_app: true }, false);

  expect(failures.map(row => row.name)).toEqual(["opencode"]);
  expect(String(failures[0].cause)).toContain("executor_app needs package executor");
});
