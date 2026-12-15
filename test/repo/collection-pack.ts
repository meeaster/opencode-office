// Run with pnpm test:collection: bin/test deliberately hides host package managers.
import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import manifest from "../../package.json";
import { approvedOverrides } from "../../src/project/policy.ts";
import template from "../../template/office/package.json";

const root = resolve(import.meta.dir, "../..");
const fixture = mkdtempSync(join(tmpdir(), "collection-"));
const repo = join(fixture, "core");

try {
  const files = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "-z", "--",
    "LICENSE", "README.md", "package.json", "sdk", "src", "packages", "template"],
  { cwd: root, encoding: "utf8" }).split("\0").filter(file => file && existsSync(join(root, file)));

  for (const file of files) {
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    copyFileSync(join(root, file), join(repo, file));
  }
  const git = (...args: Array<string>) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();

  git("init", "-q", "-b", "main");
  git("add", "-f", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "collection", "--no-gpg-sign");
  const cwd = join(fixture, "project");
  const core = `git+${pathToFileURL(repo)}#${git("rev-parse", "HEAD")}`;
  const project = { ...template, name: "fixture", dependencies: { ...template.dependencies, "@office/core": core } };

  cpSync(join(repo, "template/office"), cwd, { recursive: true });
  writeFileSync(join(cwd, "package.json"), JSON.stringify(project));
  const office = join(cwd, "office.ts");

  writeFileSync(office, readFileSync(office, "utf8").replaceAll("__OFFICE__", project.name));
  execFileSync("pnpm", ["install", "--lockfile-only", "--ignore-scripts"], { cwd, stdio: "inherit" });
  execFileSync("pnpm", ["install", "--frozen-lockfile", "--ignore-scripts"], { cwd, stdio: "inherit" });

  const installed = join(cwd, "node_modules/@office/core");
  const issues: Array<string> = [];

  for (const file of files) {
    const target = join(installed, file);

    if (file.startsWith("template/") || file === "src/AGENTS.md" || file === "packages/AGENTS.md"
        || file.includes("/test/") || /\/gui\/(?!dist\/)/.test(file)) {
      if (existsSync(target)) {
        issues.push(`unexpected ${file}`);
      }
      continue;
    }
    const source = join(repo, file);

    if (!existsSync(target)) {
      issues.push(`missing ${file}`);
    } else if (!readFileSync(source).equals(readFileSync(target))) {
      issues.push(`changed ${file}`);
    } else if ((statSync(source).mode & 0o111) !== (statSync(target).mode & 0o111)) {
      issues.push(`wrong mode ${file}`);
    }
  }
  for (const [key, file] of Object.entries(manifest.exports)) {
    const specifier = "@office/core" + key.slice(1);

    if (!existsSync(join(installed, file))) {
      issues.push(`missing export ${specifier}: ${file}`);
      continue;
    }
    strictEqual(Bun.resolveSync(specifier, cwd), realpathSync(join(installed, file)));
  }
  execFileSync(join(cwd, "node_modules/.bin/tsc"), ["--noEmit", "-p", "tsconfig.json"], { cwd, stdio: "inherit" });
  const declarations = Object.values(manifest.exports).filter(path => path.endsWith("/declaration.ts"));
  const all = { extends: "./tsconfig.json", files: declarations.map(path => join(installed, path)) };

  writeFileSync(join(cwd, "tsconfig.declarations.json"), JSON.stringify(all));
  execFileSync(join(cwd, "node_modules/.bin/tsc"), ["-p", "tsconfig.declarations.json"], { cwd, stdio: "inherit" });
  execFileSync(process.execPath, ["--no-install", "-e", `
    import { strictEqual } from "node:assert/strict";
    import { main } from "@office/core/cli";
    strictEqual(typeof main, "function");
  `], { cwd, stdio: "inherit" });
  copyFileSync(join(import.meta.dir, "collection.test.ts"), join(cwd, "collection.test.ts"));
  execFileSync(process.execPath, ["test", "--no-install", "./collection.test.ts"], { cwd, stdio: "inherit" });
  execFileSync(process.execPath, ["--no-install", "-e", `
    import { deepStrictEqual } from "node:assert/strict";
    import { loadSelection } from "@office/core";
    const selection = await loadSelection(() => import("./office.ts"));
    deepStrictEqual(selection.packages, []);
  `], { cwd, stdio: "inherit" });
  const authoring = join(installed, "packages/opencode/authoring");
  const host = join(cwd, "test/plugin-host");
  mkdirSync(host, { recursive: true });
  copyFileSync(join(authoring, "host/package.json"), join(host, "package.json"));
  copyFileSync(join(authoring, "host/types.ts.example"), join(host, "types.ts"));
  copyFileSync(join(authoring, "tsconfig.plugins.json"), join(cwd, "tsconfig.plugins.json"));
  writeFileSync(join(cwd, "package.json"), JSON.stringify({
    ...project, devDependencies: {
      ...project.devDependencies, "@opencode/plugin": manifest.devDependencies["@opencode/plugin"], redis: manifest.devDependencies.redis,
    },
  }));
  const workspace = join(cwd, "pnpm-workspace.yaml");
  const policy = readFileSync(workspace, "utf8").replace('["packages/*"]', '["packages/*", "test/plugin-host"]');
  writeFileSync(workspace, policy + "overrides: " + JSON.stringify(approvedOverrides) + "\n");
  execFileSync("pnpm", ["install", "--ignore-scripts"], { cwd, stdio: "inherit" });
  execFileSync(join(cwd, "node_modules/.bin/tsc"), ["-p", "tsconfig.plugins.json"], { cwd, stdio: "inherit" });
  deepStrictEqual(issues, []);
} finally {
  rmSync(fixture, { recursive: true, force: true });
}
