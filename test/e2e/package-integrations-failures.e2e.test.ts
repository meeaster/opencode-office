import { expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { standardProgram, typedProject } from "../support/typed-project.ts";
import { declaration } from "./package-command.fixture.ts";

type Project = Awaited<ReturnType<typeof typedProject>>;

const source = (file: string) => readFileSync(join(import.meta.dir, "../../examples/optional-integrations/packages", file), "utf8");

function routing(f: Project) {
  const probe = join(f.root, "adapter-evaluated");
  const folder = "packages/local/chatgpt-routing";
  const provider = "packages/local/mock-executor";
  f.write(`${folder}/office.ts`, source("chatgpt-routing/office.ts"));
  f.write(`${folder}/routes.ts`, source("chatgpt-routing/routes.ts"));
  f.write(`${folder}/index.ts`, `
    import definition from "./office.ts";
    import { Package } from "@office/core/sdk";
    export default Package.declare(import.meta.url, {
      id: "chatgpt-routing", description: "Routing", integrations: { "mock-executor": "./executor.ts" },
    }, definition);
  `);
  f.write(`${folder}/executor.ts`, `
    import { writeFileSync } from "node:fs";
    writeFileSync(${JSON.stringify(probe)}, "evaluated");
    ${source("chatgpt-routing/executor.ts")}
  `);
  f.write(`${provider}/handles.ts`, source("mock-executor/handles.ts"));
  f.write(`${provider}/public.ts`, 'export { mockExecutor } from "./handles.ts";');
  f.write(`${provider}/index.ts`, declaration("mock-executor", "{ setup: ctx => ctx.registry(mockExecutor.apps) }", 'import { mockExecutor } from "./handles.ts";'));
  const select = (settings: { executor?: { app: string | boolean }; routes?: { gmail: string } }, selected: boolean) => f.write("office.ts", standardProgram(`
    import Routing from "./packages/local/chatgpt-routing/index.ts";
    import Provider from "./packages/local/mock-executor/index.ts";
  `, `yield* Routing(${JSON.stringify(settings)}); ${selected ? "yield* Provider();" : ""}`));

  select({ executor: { app: true } }, true);
  f.cli(0, "sync", "--packages");
  expect(existsSync(probe)).toBe(true);
  rmSync(probe);
  const applied = f.read(".office/runtime/settings.json");
  const unchanged = () => {
    expect(f.read(".office/runtime/settings.json")).toBe(applied);
    expect(existsSync(probe)).toBe(false);
  };
  return { select, unchanged };
}

test("a selected provider's broken public export fails admission even when its adapter would add nothing", async () => {
  using f = await typedProject();
  const { select, unchanged } = routing(f);
  f.write("packages/local/mock-executor/public.ts", "export {};");
  for (const args of [["chatgpt-routing", "direct"], ["sync", "--packages"]]) {
    const failure = f.cli(1, ...args);
    expect(failure).toContain("chatgpt-routing");
    expect(failure).toContain("mock-executor");
    expect(failure).toContain("executor.ts");
    expect(failure).toContain("Export named 'mockExecutor' not found");
    unchanged();
  }
  select({}, true);
  expect(f.cli(1, "chatgpt-routing", "direct")).toContain("Export named 'mockExecutor' not found");
  unchanged();

  select({}, false);
  expect(f.cli(0, "chatgpt-routing", "direct").trim()).toBe('["gmail","calendar"]');
  f.cli(0, "sync", "--packages");
  expect(existsSync(join(f.root, "adapter-evaluated"))).toBe(false);
}, 30_000);

test("invalid settings and conflicting routes fail before adapter import whether or not the provider is selected", async () => {
  using f = await typedProject();
  const { select, unchanged } = routing(f);
  for (const [settings, problem] of [
    [{ executor: { app: "yes" } }, "Expected boolean"],
    [{ routes: { gmail: "executor" }, executor: { app: false } }, "must be true while routes.gmail is executor or both"],
  ] as const) {
    for (const selected of [true, false]) {
      select(settings, selected);
      for (const args of [["chatgpt-routing", "direct"], ["sync", "--packages"]]) {
        const failure = f.cli(1, ...args);
        expect(failure).toContain("chatgpt-routing");
        expect(failure).toContain("executor");
        expect(failure).toContain("app");
        expect(failure).toContain(problem);
        unchanged();
      }
    }
  }
}, 30_000);
