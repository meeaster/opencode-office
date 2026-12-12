import { expect, test } from "bun:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "../support/git.ts";
import { commitProject } from "../support/typed-project.ts";
import { lifecycleProject } from "./lifecycle-project.fixture.ts";

test("failed sync blocks later hooks, plugin publication, cloning and applied starts until repaired", async () => {
  using o = await lifecycleProject();
  const upstream = join(o.root, "source");
  git(["init", "-qb", "main", upstream]);
  writeFileSync(join(upstream, "README.md"), "work");
  commitProject(upstream);
  const names = ["first", "thrower", "after"];
  const mark = (name: string) => o.pkg(name, `{sync: ({office}) => Effect.sync(() => {
    appendFileSync(join(office.dir,"trace"),"${name}\\n"); return ["${name} line"];
  })}`);
  names.forEach(mark);
  o.select(names);
  o.sync();
  expect(o.read("trace")).toBe("first\nthrower\nafter\n");
  o.pkg("thrower", '{sync: () => Effect.fail(new PackageError({message:"sync boom"}))}');
  o.pkg("linked", '{setup: c => opencode.plugins.add(c,{directory:"plugin"})}', 'import {opencode} from "@office/core/opencode/handles";', 'requires:["opencode"]');
  o.write("packages/local/linked/plugin/index.ts", "export default () => ({});");
  o.select([...names, "linked"], { options: { references: { entries: [{name:"work",url:upstream,ref:"main"}] } } });
  for (const args of [["--packages"], []]) {
    rmSync(join(o.dir, "trace"));
    const output = o.cli(1, "sync", "--verbose", ...args);
    expect(output).toContain("package first: first line");
    expect(output).toContain("package thrower: its sync failed: sync boom");
    expect(o.read("trace")).toBe("first\n");
    expect(o.read(".office/packages/thrower/index.ts")).toContain("sync boom");
    expect(existsSync(join(o.dir, ".opencode/plugins/linked"))).toBe(false);
    expect(existsSync(join(o.dir, "references/work"))).toBe(false);
    expect(o.cli(1, "up")).toContain("incomplete");
    expect(o.take()).toEqual([]);
  }
  mark("thrower");
  rmSync(join(o.dir, "trace"));
  o.cli(0, "sync");
  expect(o.read("trace")).toBe("first\nthrower\nafter\n");
  expect(o.read(".opencode/plugins/linked/index.js")).toContain("__officePluginBinding");
  expect(o.read("references/work/README.md")).toBe("work");
}, 40_000);
