import { expect, test } from "bun:test";
import { declarations } from "../../../test/kernel/loader/definitions/declarations.fixture.ts";
import { writeUnit } from "../../../test/support/typed-unit.ts";

async function select(program: string) {
  using project = declarations();

  writeUnit(project.dir, { program: `yield* Office.Systemd(); ${program}` });
  const { setUp, failures } = await project.register();
  const item = setUp.find(entry => entry.name === "chatgpt-apps");

  return { item, failures };
}

test("the bridge and discovery plugin are active by default, even without Executor", async () => {
  const { item, failures } = await select("yield* Office.ChatGPTApps();");

  expect(failures).toEqual([]);
  expect(item?.settings).toEqual({ connectors: [], bridge_port: 41_442, executor_app: false, show_unselected_connectors: false });
  expect(item?.registered.additions.map(row => row.id)).toEqual(["opencode.plugins", "systemd.user-units"]);
});

test("Executor contributes the app only on request and an explicit request needs the provider", async () => {
  const disabled = await select("yield* Office.Executor(); yield* Office.ChatGPTApps();");

  expect(disabled.failures).toEqual([]);
  expect(disabled.item?.registered.additions.map(row => row.id)).not.toContain("executor.apps");
  const enabled = await select("yield* Office.Executor(); yield* Office.ChatGPTApps({ executor_app: true });");

  expect(enabled.failures).toEqual([]);
  expect(enabled.item?.registered.additions).toContainEqual({ id: "executor.apps", value: { directory: "executor-app" } });
  const missing = await select("yield* Office.ChatGPTApps({ executor_app: true });");

  expect(missing.failures.map(row => row.name)).toEqual(["chatgpt-apps"]);
  expect(String(missing.failures[0].cause)).toContain("executor_app needs package executor");
});
