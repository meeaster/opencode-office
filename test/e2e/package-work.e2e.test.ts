import { expect, test } from "bun:test";
import { cpSync, existsSync } from "node:fs";
import { join } from "node:path";
import { toolPath } from "../../src/tool.ts";
import { git } from "../support/git.ts";
import { commitProject, standardProgram, typedProject } from "../support/typed-project.ts";

test("failed and malformed items fail full sync but peers and reference clones complete", async () => {
  using o = await typedProject();
  const origin = join(o.dir, "origin");
  git(["init", "-qb", "main", origin]);
  o.write("origin/document", "manual");
  commitProject(origin);
  cpSync(toolPath("examples/package-work/packages/mirrors"), join(o.dir, "packages/local/mirrors"), { recursive: true });
  o.write("packages/local/index.ts", `
    export { default as Mirrors } from "./mirrors/index.ts";
    export { Invalid } from "./invalid/index.ts";
  `);
  o.write("packages/local/invalid/index.ts", `
    import { Effect } from "effect";
    import { Package } from "@office/core/sdk";
    export const Invalid = Package.declare(import.meta.url, { id: "invalid", description: "Malformed result" }, Package.define({
      fullSync: () => Effect.succeed([{ item: "unfinished", run: () => Effect.succeed({ ok: false }) }]),
    }));
  `);
  const select = (fail: boolean) => o.write("office.ts", standardProgram(
    'import { Mirrors, Invalid } from "@fixture/local";',
    `yield* Mirrors({ mirrors: [{ name: "healthy", url: "${origin}" }${fail ? `, { name: "gone", url: "${origin}/missing" }` : ""}] }); ${fail ? "yield* Invalid();" : ""}`,
    '{ references: { entries: [{ name: "manual", url: "../../origin" }] } }',
  ));
  select(true);
  o.cli(0, "sync", "--packages");
  expect(existsSync(join(o.dir, "references/manual"))).toBe(false);
  const full = o.cli(1, "sync");
  expect(full).toContain("FAILED package mirrors: gone: fatal:");
  expect(full).toContain("mirrors: healthy: reachable");
  expect(full).toContain("FAILED package invalid: unfinished:");
  expect(o.read("references/manual/document")).toBe("manual");
  select(false);
  expect(o.cli(0, "sync")).toContain("mirrors: healthy: reachable");
}, 20_000);

test("sync and plugin delivery failures stop full-sync work and preserve the owner's plugin", async () => {
  using o = await typedProject();
  o.write("office.ts", standardProgram('import { Probe } from "@fixture/local";', "yield* Probe();",
    '{ references: { entries: [{ name: "manual", url: "../../absent" }] } }'));
  const select = (fail: boolean) => o.write("packages/local/index.ts", `
    import { Effect } from "effect";
    import { appendFileSync } from "node:fs";
    import { Package, PackageError } from "@office/core/sdk";
    import { opencode } from "@office/core/opencode/handles";
    const trace = step => appendFileSync(new URL("../../trace", import.meta.url), step + "\\n");
    export const Probe = Package.declare(import.meta.url, { id: "probe", description: "Probe" }, Package.define({
      ${fail ? "" : 'setup: ctx => opencode.plugins.add(ctx, { directory: "plugin" }),'}
      sync: () => Effect.gen(function* () {
        trace("sync");
        ${fail ? 'return yield* new PackageError({ message: "breaker broke" });' : ""}
      }),
      fullSync: () => Effect.sync(() => { trace("full"); return []; }),
    }));
  `);
  select(true);
  expect(o.cli(1, "sync")).toContain("breaker broke");
  expect(o.read("trace")).toBe("sync\n");
  select(false);
  o.write("packages/local/plugin/index.ts", "export default { id: 'probe', setup() {} };");
  const plugin = ".opencode/plugins/probe/index.js";
  o.write(plugin, "// the owner's own\n");
  expect(o.cli(1, "sync")).toContain("cannot replace unowned or changed plugin .opencode/plugins/probe");
  expect(o.read("trace")).toBe("sync\n");
  expect(existsSync(join(o.dir, "references/manual"))).toBe(false);
  expect(o.read(plugin)).toBe("// the owner's own\n");
}, 20_000);
