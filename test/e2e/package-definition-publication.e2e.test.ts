import { expect, test } from "bun:test";
import { existsSync, readlinkSync, realpathSync, statSync, symlinkSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { readAppliedSettings } from "../../sdk/applied-settings.ts";
import { run } from "../support/effect.ts";
import { standardProgram, typedProject } from "../support/typed-project.ts";

test("fresh imports change defaults; broken imports, conflicting IDs and foreign peers leave the last delivery intact", async () => {
  using o = await typedProject();
  const select = () => o.write("office.ts", standardProgram('import { Notes } from "@fixture/local";', "yield* Notes({});"));
  const notes = `
    import { Effect, Schema } from "effect";
    import { Package } from "@office/core/sdk";
    import { opencode } from "@office/core/opencode/handles";
    import { tools } from "@office/core/tools/handles";
    import { count } from "./defaults.ts";
    import { appendFileSync } from "node:fs";
    export const Notes = Package.declare(import.meta.url, { id: "notes", description: "Notes" }, Package.define({
      settings: Schema.Struct({ count: Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(count))) }),
      setup: ctx => Effect.gen(function* () {
        yield* tools.require(ctx, { name: "bun", minimum: "1.4.4", bin: ["bun"] });
        yield* opencode.plugins.add(ctx, { directory: "plugin" });
      }),
      sync: ({ office }) => Effect.sync(() => appendFileSync(office.dir + "/trace", "ran\\n")),
    }));
  `;
  select();
  o.write("packages/local/index.ts", notes);
  const defaults = "packages/local/defaults.ts";
  o.write(defaults, "export const count: number = 3;");
  o.write("packages/local/plugin/index.ts", 'export default { id: "notes", setup() {} };');
  o.write("packages/local/compose.yaml", "services:\n  notes:\n    image: example/notes\n");
  o.cli(0, "sync");
  const settings = () => run(readAppliedSettings(o.dir, "notes"));
  expect(await settings()).toEqual({ count: 3 });
  expect(existsSync(join(o.dir, "packages/local/.settings.json"))).toBe(false);
  expect(o.cli(1, "check")).toMatch(/^ok +package notes: .*compose.yaml contributes services notes/m);
  o.write(defaults, "export const count: number = 7;");
  o.cli(0, "sync", "--packages");
  const plugin = ".opencode/plugins/notes/index.js";
  const state = () => ({
    pin: o.read("office.lock"), trace: o.read("trace"), plugin: o.read(plugin),
    delivered: o.read(".office/packages/notes/defaults.ts"),
    inode: statSync(join(o.dir, ".office/packages/notes")).ino,
  });
  const prior = state();
  expect(prior.pin).toContain("core:bun:");
  expect(prior.trace).toBe("ran\nran\n");
  expect(prior.delivered).toContain("= 7;");
  o.write(defaults, 'export const count = 8; throw new Error("bad notes import");');
  for (const args of [["sync", "--packages"], ["check"]]) {
    expect(o.cli(1, ...args)).toContain("bad notes import");
    expect(state()).toEqual(prior);
  }
  o.write(defaults, "export const count = 9;");
  o.write("packages/local/index.ts", notes.replace('id: "notes"', 'id: "references"'));
  expect(o.cli(1, "sync")).toContain("duplicate selection of references");
  expect(state()).toEqual(prior);
  expect(await settings()).toEqual({ count: 7 });
  o.write("packages/local/index.ts", notes);
  const peer = join(realpathSync(join(o.dir, "node_modules/@office/core")), "../../effect");
  const target = readlinkSync(peer);
  unlinkSync(peer);
  symlinkSync(join(o.dir, "node_modules/@effect/platform-bun"), peer);
  expect(o.cli(1, "sync")).toContain("private effect resolves to a different installation");
  expect(state()).toEqual(prior);
  unlinkSync(peer);
  symlinkSync(target, peer);
  o.write("office.ts", standardProgram());
  o.cli(0, "sync", "--packages");
  expect(existsSync(join(o.dir, plugin))).toBe(false);
  expect(o.read("trace")).toBe(prior.trace);
}, 30_000);
