import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { lifecycleProject } from "./lifecycle-project.fixture.ts";

test("sync validates replacement settings and assets before publishing; accepted seeds respect owner edits", async () => {
  using f = await lifecycleProject();
  const pkg = "packages/local/shared";
  const define = (type = "String", directory = "plugin", failure = "") => f.pkg("shared", `{
    settings: Schema.Struct({ title: Schema.${type} }),
    setup: ctx => Effect.gen(function* () {
      yield* seeds.add(ctx, { destination: "seeded", source: "seed" });
      yield* opencode.plugins.add(ctx, { directory: "${directory}" });
      ${failure}
    }),
  }`, `import { seeds } from "@office/core/seeds/handles";
       import { opencode } from "@office/core/opencode/handles";`, 'requires: ["seeds", "opencode"]');
  define();
  f.write(`${pkg}/plugin/index.ts`, "// original");
  f.write(`${pkg}/seed/shared.md`, "seed\n");
  f.write(`${pkg}/seed/edited.md`, "seed\n");
  f.select([], { imports: 'import Shared from "./packages/local/shared/index.ts";', before: 'yield* Shared({ title: "Mine" });' });
  f.sync();
  f.write("seeded/edited.md", "the owner's edit\n");
  const snapshot = () => [
    ".office/runtime/settings.json", ".office/runtime/synced.json", "office.lock", "pnpm-lock.yaml",
    "seeded/shared.md", "seeded/edited.md", ".office/seeds/receipts.json", ".opencode/plugins/shared/index.js",
  ].map(file => f.read(file));
  const before = snapshot();
  f.write(`${pkg}/plugin/index.ts`, "// replacement");
  for (const file of ["shared", "edited", "extra"]) {
    f.write(`${pkg}/seed/${file}.md`, "updated seed\n");
  }
  for (const [type, directory, failure, reason] of [
    ["Boolean", "plugin", "", "title"],
    ["String", "missing", "", "missing"],
    ["String", "plugin", 'return yield* new PackageError({ message: "interrupted replacement" });', "interrupted replacement"],
  ]) {
    define(type, directory, failure);
    expect(f.cli(1, "sync", "--packages")).toContain(reason);
    expect(snapshot()).toEqual(before);
    expect(existsSync(join(f.dir, "seeded/extra.md"))).toBe(false);
  }
  define();
  expect(f.sync()).toContain("pending seeded/edited.md");
  expect(f.read("seeded/shared.md")).toBe("updated seed\n");
  expect(f.read("seeded/extra.md")).toBe("updated seed\n");
  const diff = f.cli(0, "seeds", "diff", "seeded/edited.md");
  expect(diff).toContain("+updated seed");
  expect(diff).toContain("+the owner's edit");
  expect(diff).toContain("Keep owner deletions deleted, including package rewrites of deleted rules or sections.");
  expect(diff).toContain("office seeds settle seeded/edited.md");
  expect(f.cli(0, "seeds", "settle", "seeded/edited.md")).toContain("settled seeded/edited.md");
  expect(f.cli(0, "seeds", "diff")).toContain("No seeds are pending.");
  expect(f.read("seeded/edited.md")).toBe("the owner's edit\n");
}, 40_000);
