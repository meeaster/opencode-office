import { expect, test } from "bun:test";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { git } from "../support/git.ts";
import { commitProject, standardProgram, typedProject } from "../support/typed-project.ts";

test("a moved Git tag stays frozen on repair; targeted update changes installed code, and only sync changes delivery", async () => {
  using o = await typedProject({ withInstaller: true });
  const repo = join(o.root, "upstream");
  git(["init", "-q", "-b", "main", repo]);
  const pkg = join(repo, "packages/shared");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({
    name: "@team/shared", version: "1.0.0", type: "module", exports: "./index.ts",
    peerDependencies: { "@office/core": "*", effect: "4.2.1" },
  }));
  writeFileSync(join(pkg, "index.ts"), `
    import { Effect, Schema } from "effect";
    import { Package, PackageError } from "@office/core/sdk";
    import { references } from "@office/core/references/handles";
    import { title } from "./title.ts";
    export const Shared = Package.declare(import.meta.url, { id: "shared", description: "Shared" }, Package.define({
      setup: ctx => Effect.gen(function* () {
        yield* references.add(ctx, { name: title, url: "../../local" });
        if (title === "later" && !ctx.settings.accept) return yield* new PackageError({ message: "new pin requires acceptance" });
      }),
      settings: Schema.Struct({ accept: Schema.optionalKey(Schema.Boolean), title: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed(title))) }),
    }));
  `);
  const tag = (title: string) => {
    writeFileSync(join(pkg, "title.ts"), `export const title: string = "${title}";\n`);
    const sha = commitProject(repo);
    git(["tag", "-f", "v1"], repo);
    return sha;
  };
  const first = tag("original");
  const spec = `git+${pathToFileURL(repo)}#v1&path:/packages/shared`;
  const manifest = o.read("package.json").replace('"dependencies": {', `"dependencies": {\n    "@team/shared": "${spec}",`);
  o.write("package.json", manifest);
  o.write("office.ts", standardProgram('import { Shared } from "@team/shared";', "yield* Shared({});"));
  o.cli(0, "install", "--resolve");
  o.cli(0, "sync", "--packages");
  const applied = () => o.cli(0, "settings", "get", "shared");
  const delivered = () => o.read(".office/packages/shared/title.ts");
  expect(delivered()).toContain("original");
  const lock = o.read("pnpm-lock.yaml");
  expect(lock).toContain(first);
  const references = () => o.read(".office/data/references/resolved.json");
  const previous = references();
  expect(previous).toContain("original");
  const second = tag("later");
  renameSync(repo, `${repo}-offline`);
  rmSync(join(o.dir, "node_modules"), { recursive: true });
  o.cli(0, "install");
  expect(o.read("pnpm-lock.yaml")).toBe(lock);
  expect(o.read("node_modules/@team/shared/title.ts")).toContain("original");

  using cold = await typedProject({ withInstaller: true });
  cold.write("package.json", manifest);
  cold.write("pnpm-lock.yaml", lock);
  expect(cold.cli(1, "install")).toContain("Screened pnpm install failed");
  expect(cold.read("pnpm-lock.yaml")).toBe(lock);
  expect(cold.read("package.json")).toBe(manifest);
  renameSync(`${repo}-offline`, repo);
  expect(o.cli(0, "packages", "update", "@team/shared")).toContain(second);
  expect(o.read("package.json")).toBe(manifest);
  expect(o.read("pnpm-lock.yaml")).toContain(second);
  expect(o.read("node_modules/@team/shared/title.ts")).toContain("later");
  expect(delivered()).toContain("original");
  expect(applied()).toContain("original");
  expect(o.cli(1, "applied", "references", "update")).toContain("graph");
  expect(o.cli(1, "sync", "--packages")).toContain("new pin requires acceptance");
  expect(o.cli(1, "references", "list")).toContain("new pin requires acceptance");
  expect(references()).toBe(previous);
  expect(delivered()).toContain("original");

  o.write("office.ts", standardProgram('import { Shared } from "@team/shared";', "yield* Shared({ accept: true });"));
  o.cli(0, "sync", "--packages");
  expect(delivered()).toContain("later");
  expect(references()).toContain("later");
  expect(applied()).toContain("later");
}, 60_000);
