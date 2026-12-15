import { expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { commitProject, standardProgram, typedProject } from "../../../test/support/typed-project.ts";
import { command, gitAt, snapshot, write } from "./opencode-scope.fixture.ts";

test("frozen repair restores the pinned plugin; an invalid update preserves its delivery and withdrawal retains the panel", async () => {
  using f = await typedProject({ withInstaller: true });
  const repo = join(f.root, "upstream");
  const pkg = join(repo, "packages/folio");
  const git = (...args: Array<string>) => gitAt(repo, f.env, ...args);
  write(join(pkg, "package.json"), JSON.stringify({
    name: "@team/folio", version: "1.0.0", type: "module", exports: "./index.ts",
    peerDependencies: { "@office/core": "*", effect: "4.2.1" },
  }));
  git("init", "-q", "-b", "main");
  write(join(pkg, "src/server/index.js"), command("bound-asset"));
  write(join(pkg, "dist/panel.cjs"), "// edition A");
  const tag = (file: string) => {
    write(join(pkg, "index.ts"), `
      import { Effect } from "effect";
      import { Package } from "@office/core/sdk";
      import { opencode } from "@office/core/opencode/handles";
      export const Folio = Package.declare(import.meta.url, { id: "folio", description: "Fixture" }, Package.define({
        setup: ctx => Effect.gen(function* () {
          yield* opencode.plugins.add(ctx, { directory: "src/server" });
          yield* opencode.panels.add(ctx, { file: "${file}" });
        })
      }));
    `);
    const sha = commitProject(repo);
    git("tag", "-f", "stable");
    return sha;
  };
  const first = tag("dist/panel.cjs");
  const spec = `git+${pathToFileURL(repo)}#stable&path:/packages/folio`;
  f.write("package.json", f.read("package.json").replace('"dependencies": {', `"dependencies": {\n    "@team/folio": "${spec}",`));
  f.write("office.ts", standardProgram('import { Folio } from "@team/folio";', "yield* Folio();"));
  f.cli(0, "install", "--resolve");
  f.cli(0, "sync", "--packages");
  const copy = join(f.dir, ".opencode/plugins/folio");
  const panel = join(f.env.OFFICE_APP_PANELS_DIR, "folio/gui-experimental.cjs");
  expect(f.read(".opencode/plugins/folio/index.js")).toContain("bound-asset");
  const delivered = snapshot(copy);
  const second = tag("missing.cjs");
  rmSync(join(f.dir, "node_modules"), { recursive: true });
  f.cli(0, "install");
  expect(f.read("pnpm-lock.yaml")).toContain(first);
  expect(f.read("node_modules/@team/folio/index.ts")).toContain("dist/panel.cjs");
  f.cli(0, "sync", "--packages");
  expect(f.cli(0, "packages", "update", "@team/folio")).toContain(second);
  expect(f.cli(1, "sync", "--packages")).toContain("existing regular file");
  expect(snapshot(copy)).toEqual(delivered);
  expect(f.read(".office/packages/folio/index.ts")).toContain("dist/panel.cjs");
  // Switching origin keeps one owned bundle, with the workspace implementation.
  expect(readFileSync(panel, "utf8")).toBe("// edition A");
  f.write("packages/local/index.ts", f.read(".office/packages/folio/index.ts").replace("dist/panel.cjs", "desktop/panel.cjs"));
  f.write("packages/local/desktop/panel.cjs", "// workspace");
  f.write("packages/local/src/server/index.js", command("workspace-asset"));
  f.write("office.ts", standardProgram('import { Folio } from "@fixture/local";', "yield* Folio();"));
  f.cli(0, "sync", "--packages");
  expect(f.read(".opencode/plugins/folio/index.js")).toContain("workspace-asset");
  expect(f.read(".opencode/plugins/folio/index.js")).not.toContain("bound-asset");
  f.write("office.ts", standardProgram());
  f.cli(0, "sync", "--packages");
  expect(existsSync(copy)).toBe(false);
  expect(readFileSync(panel, "utf8")).toBe("// workspace");
  expect(f.cli(0, "opencode", "inspect")).toContain("desktop: retained panel, not declared by its package");
}, 60_000);
