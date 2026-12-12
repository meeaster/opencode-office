import { expect, test } from "bun:test";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "../support/git.ts";
import { packageProject } from "../support/package-project.ts";
import { commitProject, standardProgram } from "../support/typed-project.ts";

test("a fresh office syncs and checks without Repos and can clone references", async () => {
  using o = await packageProject();
  const starter = join(o.root, "starter");
  o.cli(0, "init", starter);
  const folders = readdirSync(starter, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
  expect(folders).toEqual([".git", ".opencode", "executor-apps", "test"]);
  const upstream = join(o.root, "origin");
  git(["init", "-q", "-b", "main", upstream]);
  writeFileSync(join(upstream, "README.md"), "docs\n");
  commitProject(upstream);

  expect(o.read(".gitignore")).toMatch(/^\/repos\/\n\/scratch\/$/m);
  expect(readdirSync(o.path("executor-apps"))).toEqual(["opencode"]);
  expect(o.has("repos")).toBe(false);
  expect(o.has("office.yaml")).toBe(false);
  o.select([], { references: { entries: [{ name: "docs", url: upstream, ref: "main", description: "The docs" }] } });
  o.cli(0, "sync");
  expect(o.cli(0, "references", "list")).toContain("docs\t");
  expect(o.read("references/docs/README.md")).toBe("docs\n");
  expect(o.has(".office/packages/repos")).toBe(false);
  const checked = o.cli(0, "check");
  expect(checked).not.toMatch(/is not ignored|\.opencode\/ folder/i);
  expect(checked).toMatch(/^ok\s+package references\b/m);
}, 20_000);

test("an unknown Standard option is diagnosed with absent or empty delivery folders", async () => {
  using o = await packageProject();
  o.write("office.ts", standardProgram("", "", "{ unknown_key: [] }"));
  expect(o.cli(1, "check")).toContain("unknown_key");
  expect(o.has(".office/packages")).toBe(false);
  mkdirSync(o.path(".office/packages"), { recursive: true });
  expect(o.cli(1, "references", "list")).toContain("unknown_key");
  expect(readdirSync(o.path(".office/packages"))).toEqual([]);
}, 15_000);
