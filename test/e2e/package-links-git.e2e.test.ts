import { expect, test } from "bun:test";
import { renameSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { git } from "../support/git.ts";
import { packageProject, write } from "../support/package-project.ts";
import { commitProject } from "../support/typed-project.ts";
import { consumer, published } from "./package-links.fixture.ts";

test("a local consumer reads new Git exports only after update; failed admission keeps the published record", async () => {
  using o = await packageProject({ withInstaller: true });
  const repo = join(o.root, "provider");
  git(["init", "-q", "-b", "main", repo]);
  const release = (name: string, exports: Record<string, string>) => {
    write(join(repo, "package.json"), JSON.stringify({
      name: "@team/provider", version: "1.0.0", type: "module", peerDependencies: { "@office/core": "*", effect: "4.2.1" },
      exports: { ".": "./index.ts", "./value": "./value.ts", ...exports },
    }));
    write(join(repo, "index.ts"), 'import {Package} from "@office/core/sdk"; export const Provider = Package.declare(import.meta.url,{id:"provider",description:"shared"},Package.define({}));');
    write(join(repo, "value.ts"), `export const value = "${name}";`);
    write(join(repo, "extra.ts"), 'export const extra = "extra";');
    return commitProject(repo);
  };
  release("one", {});
  const spec = `git+${pathToFileURL(repo)}#main`;
  o.write("package.json", o.read("package.json").replace('"dependencies": {', `"dependencies": {"@team/provider":"${spec}",`));
  o.cli(0, "install", "--resolve");
  o.select(["consumer"], {}, 'import {Provider} from "@team/provider";', "yield* Provider();");
  consumer(o, 'import {value} from "@team/provider/value";', "value");
  o.sync();
  expect(published(o)).toContainEqual(expect.objectContaining({ name: "one" }));

  const second = release("two", { "./extra": "./extra.ts" });
  consumer(o, 'import {value} from "@team/provider/value"; import {extra} from "@team/provider/extra";', "`${value}-${extra}`");
  expect(o.sync(1)).toContain("Cannot find package '@team/provider'");
  expect(o.cli(0, "packages", "update", "@team/provider")).toContain(second);
  expect(published(o)).toContainEqual(expect.objectContaining({ name: "one" }));
  o.sync();
  expect(o.cli(0, "references", "list")).toContain("two-extra\thttps://example.invalid/r.git\tpackage consumer");
  expect(published(o)).not.toContainEqual(expect.objectContaining({ name: "one" }));

  const lock = o.read("office.lock");
  const graph = o.read("pnpm-lock.yaml");
  const before = published(o);
  renameSync(repo, `${repo}-offline`);
  o.write("package.json", o.read("package.json").replace("#main", `#${"a".repeat(40)}`));
  expect(o.sync(1)).toContain("office install");
  expect(o.read("office.lock")).toBe(lock);
  expect(o.read("pnpm-lock.yaml")).toBe(graph);
  expect(published(o)).toEqual(before);
}, 60_000);
