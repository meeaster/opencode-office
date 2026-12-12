import { expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { git } from "../support/git.ts";
import { commitProject } from "../support/typed-project.ts";
import { declaration, lifecycleProject } from "./lifecycle-project.fixture.ts";

test("refresh moves a tracked collection and uses a single gathering for resolution, publication, start and check", async () => {
  using o = await lifecycleProject(true);
  o.consent();
  const repo = join(o.root, "upstream");
  git(["init", "-qb", "main", repo]);
  const pkg = join(repo, "packages/moving");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({
    name: "@team/moving", version: "1.0.0", type: "module", exports: "./index.ts",
    peerDependencies: { "@office/core": "*", effect: "4.2.1" },
  }));
  const step = String.raw`const step = name => Effect.sync(() => appendFileSync(join(process.env.HOME,"trace"),name+"\n"));`;
  writeFileSync(join(pkg, "index.ts"), declaration("moving", `{
    setup: () => step("setup"), resolve: () => step("resolve"), sync: () => step("sync"),
    fullSync: () => Effect.succeed([{item:"pull", run: () => step("full").pipe(Effect.as({ok:true}))}]),
    up: () => step("up"), check: () => step("check").pipe(Effect.as([]))
  }`, step));
  const first = commitProject(repo);
  const spec = `git+${pathToFileURL(repo)}#main&path:/packages/moving`;
  o.write("package.json", o.read("package.json").replace('"dependencies": {', `"dependencies": {\n    "@team/moving": "${spec}",`));
  o.pkg("local", '{sync: () => step("local")}', step);
  o.select(["local"], { imports: 'import Moving from "@team/moving";', before: "yield* Moving();" });
  o.cli(0, "install", "--resolve");
  expect(o.read("pnpm-lock.yaml")).toContain(first);
  o.sync();
  writeFileSync(join(pkg, "new"), "moved");
  const next = commitProject(repo);
  rmSync(join(o.home, "trace"));
  o.cli(0, "refresh");
  expect(o.read("pnpm-lock.yaml")).toContain(next);
  expect(o.read(".office/packages/moving/new")).toBe("moved");
  expect(o.read("../home/trace")).toBe("setup\nresolve\nsync\nlocal\nfull\nup\ncheck\n");
}, 40_000);
