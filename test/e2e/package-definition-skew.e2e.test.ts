import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { toolPath } from "../../src/tool.ts";
import { git } from "../support/git.ts";
import { commitProject, typedProject } from "../support/typed-project.ts";

test("switching launchers keeps the installed Git handler; reinstall changes commands before sync replaces delivery", async () => {
  using f = await typedProject({ withInstaller: true });
  const manifest = f.read("package.json");
  const spec = /"@office\/core": "(git\+file:[^"]+)"/.exec(manifest)?.[1];
  if (!spec) {
    throw new Error("Expected a local Git core");
  }
  const variant = join(f.root, "variant");
  git(["clone", "-q", "--no-hardlinks", spec.slice(4).split("#")[0], variant]);
  const file = "packages/references/office.ts";
  const original = readFileSync(join(variant, file), "utf8");
  const changed = original.replace("result: listReferences }", 'result(inputs) { console.error("variant package handler"); return listReferences(inputs); } }');
  expect(changed).not.toBe(original);
  writeFileSync(join(variant, file), changed);
  f.write("package.json", manifest.replace(spec, `git+${pathToFileURL(variant)}#${commitProject(variant)}`));
  f.cli(0, "install", "--resolve");
  const sync = Bun.spawnSync([toolPath("bin/office"), "--office", f.dir, "sync", "--packages"], { env: f.env, cwd: f.root });
  expect(sync.exitCode, sync.stderr.toString()).toBe(0);
  expect(f.cli(0, "references", "list")).toContain("variant package handler");
  expect(f.cli(0, "--help")).toContain("references list");
  f.cli(0, "sync", "--packages");
  expect(f.cli(0, "references", "list")).toContain("variant package handler");

  f.write("package.json", manifest);
  f.cli(0, "install", "--resolve");
  expect(f.cli(0, "references", "list")).toBe("");
  expect(f.read(`.office/${file}`)).toBe(changed);
  f.cli(0, "sync", "--packages");
  expect(f.read(`.office/${file}`)).toBe(original);
}, 60_000);
