import { expect, test } from "bun:test";
import { existsSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";

import { standardProgram, typedProject } from "../support/typed-project.ts";

test("package-only sync runs the sync hook, full sync adds work, and failed admission runs neither", async () => {
  using o = await typedProject();
  o.write("packages/local/index.ts", `
    import { Effect, FileSystem, Schema } from "effect";
    import { Package } from "@office/core/sdk";
    const trace = (dir, step) => FileSystem.FileSystem.use(fs => fs.writeFileString(dir + "/trace", step + "\\n", { flag: "a" })).pipe(Effect.orDie);
    export const Tracer = Package.declare(import.meta.url, { id: "tracer", description: "Trace sync work" }, Package.define({
      settings: Schema.Struct({ active: Schema.Boolean }),
      sync: ({ office }) => trace(office.dir, "sync"),
      fullSync: ({ office }) => Effect.succeed([{ item: "trace", run: () => trace(office.dir, "full").pipe(Effect.as({ ok: true, summary: "traced" })) }]),
    }));
  `);
  const select = (value: string) => o.write("office.ts", standardProgram('import { Tracer } from "@fixture/local";', `yield* Tracer({ active: ${value} });`));
  select("true");
  expect(existsSync(join(o.dir, "trace"))).toBe(false);
  o.cli(0, "sync", "--packages");
  expect(o.read("trace")).toBe("sync\n");
  o.cli(0, "sync");
  expect(o.read("trace")).toBe("sync\nsync\nfull\n");
  select('"sometimes"');
  expect(o.cli(1, "sync")).toContain("active");
  expect(o.read("trace")).toBe("sync\nsync\nfull\n");
}, 30_000);

test("installed code and authorization are independent across cases copied from one installation", async () => {
  using first = await typedProject();
  using second = await typedProject();
  const manifest = "node_modules/@office/core/package.json";
  const original = second.read(manifest);
  const file = realpathSync(join(first.dir, manifest));
  expect(file.startsWith(`${first.dir}/node_modules/`)).toBe(true);
  expect(statSync(file).ino).not.toBe(statSync(join(second.dir, manifest)).ino);
  const otherMachine = Bun.spawnSync([first.exe, "--office", first.dir, "plan"], { cwd: second.dir, env: second.env });
  expect(otherMachine.exitCode).toBe(1);
  expect(otherMachine.stderr.toString()).toContain("office install --office");
  first.write(manifest, "{}");
  expect(first.cli(1, "plan")).toContain("office install");
  expect(second.read(manifest)).toBe(original);
  second.cli(0, "plan");
}, 15_000);
