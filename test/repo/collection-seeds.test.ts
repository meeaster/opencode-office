import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Effect } from "effect";
import { opencode } from "@office/core/opencode/handles";
import { seeds } from "@office/core/seeds/handles";
import { applySeeds } from "../../packages/seeds/seeds.ts";
import { gatherProject } from "../../src/typed-gather.ts";
import { run } from "../support/effect.ts";
import { fakeMise, pinnedWorld } from "../support/mise.ts";

test("Knowledge and Workflows contribute plugins and seed only missing guidance", async () => {
  const root = mkdtempSync(join(tmpdir(), "collection-seeds-"));
  const core = resolve(import.meta.dir, "../..");
  const entry = join(root, "office.ts");

  try {
    mkdirSync(join(root, "node_modules/@office"), { recursive: true });
    symlinkSync(core, join(root, "node_modules/@office/core"));
    symlinkSync(join(core, "node_modules/effect"), join(root, "node_modules/effect"));
    writeFileSync(entry, `
      import { Effect } from "effect";
      import { Office } from "@office/core";
      import { Standard } from "@office/core/standard";
      import { Knowledge } from "@office/core/knowledge";
      import { Workflows } from "@office/core/workflows";
      export default Office.define({ name: "studio" }, Effect.gen(function* () {
        yield* Standard();
        yield* Knowledge();
        yield* Workflows();
      }));
    `);
    const { gather } = await run(gatherProject({
      root, minimumReleaseAgeHours: 72, collections: [{ name: "@office/core", folder: core, commit: "a".repeat(40) }],
    }).pipe(Effect.provide(fakeMise(pinnedWorld(entry)).layer)));
    const plugins = gather.entries(opencode.plugins).map(item => item.owner);
    const declarations = gather.entries(seeds);

    for (const id of ["knowledge", "workflows"]) {
      expect(plugins).toContain(id);
      expect(declarations.map(item => item.owner)).toContain(id);
    }

    mkdirSync(join(root, "knowledge/old"), { recursive: true });
    writeFileSync(join(root, "knowledge/old/export.md"), "Legacy article\n");
    await run(applySeeds(root, declarations));
    expect(existsSync(join(root, "knowledge/AGENTS.md"))).toBe(false);
    writeFileSync(join(root, "knowledge/AGENTS.md"), "Existing guidance\n");
    const workflows = join(root, "workflows/AGENTS.md");

    expect(readFileSync(workflows, "utf8")).toBe(readFileSync(join(core, "packages/workflows/seed/workflows/AGENTS.md"), "utf8"));
    writeFileSync(workflows, "Our own\n");
    expect(await run(applySeeds(root, declarations))).toEqual([]);
    expect(readFileSync(workflows, "utf8")).toBe("Our own\n");
    expect(readFileSync(join(root, "knowledge/AGENTS.md"), "utf8")).toBe("Existing guidance\n");
    expect(readFileSync(join(root, "knowledge/old/export.md"), "utf8")).toBe("Legacy article\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
