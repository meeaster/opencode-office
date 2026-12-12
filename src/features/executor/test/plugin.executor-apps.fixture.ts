import { expect } from "bun:test";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fakeExecutor, typecheckCache } from "../../../../packages/executor/test/fake-executor.ts";
import { standardProgram, typedProject } from "../../../../test/support/typed-project.ts";
import { promptEntries } from "../../../../test/support/plugin.prompt.ts";
import { toolPath } from "../../../tool.ts";

export type Project = Awaited<ReturnType<typeof typedProject>>;

export async function fixture() {
  const f = await typedProject();
  symlinkSync(toolPath("node_modules"), join(f.root, "node_modules"));
  symlinkSync(f.exe, join(f.bin, "office"));
  const executor = fakeExecutor();
  Object.assign(f.env, { EXECUTOR_PORT: new URL(executor.url).port });
  const state = join(f.home, ".local/share/office/studio");
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, "office-executor.env"), "EXECUTOR_TOKEN=fixture\n");
  rmSync(join(f.dir, "executor-apps/opencode"), { recursive: true, force: true });
  return { ...f, executor, async [Symbol.asyncDispose]() { await executor.stop(); f[Symbol.dispose](); } };
}

export async function cli(f: Project, status: number, ...args: Array<string>) {
  const child = Bun.spawn([f.exe, "--office", f.dir, ...args], { cwd: f.dir, env: f.env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
  expect(code, stdout + stderr).toBe(status);
  return { stdout, stderr, both: stdout + stderr };
}

export function widgets(f: Project) {
  f.write("packages/local/index.ts", `
    import { Effect, Schema } from "effect";
    import { Package } from "@office/core/sdk";
    export const Widgets = Package.declare(import.meta.url, {
      id: "widgets", description: "Widgets", integrations: { executor: "./executor.ts" },
    }, Package.define({
      namespace: "widget",
      settings: Schema.Struct({
        app: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
        directory: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("executor-app"))),
      }),
      setup: ctx => ctx.settings.app ? ctx.providers.require("executor", "app") : Effect.void,
    }));
  `);
  f.write("packages/local/executor.ts", `
    import { Effect } from "effect";
    import { executor } from "@office/core/executor/handles";
    import { Package } from "@office/core/sdk";
    export default Package.integration()({ setup: ctx => ctx.settings.app ? executor.apps.add(ctx, { directory: ctx.settings.directory }) : Effect.void });
  `);
  f.write("packages/local/executor-app/package.json", '{ "description": "Widgets for the office.", "dependencies": { "apps": "0.0.1" } }\n');
  f.write("packages/local/executor-app/package.ts", "export const settings = { app: false, directory: \"executor-app\" };\nexport const opencode = \"container\";\n");
  f.write("packages/local/executor-app/index.ts", 'import { settings } from "./package.js";\nexport const on: boolean = settings.app;\n');
  typecheckCache(f.root);
}

export async function appsEntry(f: Project) {
  return (await promptEntries(f.bin, f.dir, f.dir, ["executor"])).executor ?? "";
}

export function select(f: Project, calls: string, options = "") {
  f.write("office.ts", standardProgram(`
    import { Executor } from "@office/core/executor";
    import { Design } from "@office/core/design";
    ${calls.includes("Widgets") ? 'import { Widgets } from "@fixture/local";' : ""}
  `, calls, options));
}
export const app = "yield* Executor(); yield* Widgets({ app: true });";
