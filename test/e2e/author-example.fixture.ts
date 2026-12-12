import { expect } from "bun:test";
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { toolPath } from "../../src/tool.ts";
import type { typedProject } from "../support/typed-project.ts";

type Project = Awaited<ReturnType<typeof typedProject>>;

export function check(f: Project, include?: Array<string>) {
  if (include) {
    f.write("example.json", JSON.stringify({ extends: "./tsconfig.json", include }));
  }
  const result = Bun.spawnSync([
    toolPath("node_modules/.bin/tsc"), "--pretty", "false", "--typeRoots", toolPath("node_modules/@types"), "-p", include ? "example.json" : "tsconfig.json",
  ], { cwd: f.dir, env: f.env });
  const output = result.stdout.toString() + result.stderr.toString();
  return { status: result.exitCode, diagnostics: output.trim().split("\n").filter(line => line && !line.startsWith("  ")).map(line => line.replace(/: error (TS\d+): .*/, " $1")) };
}

export function install(f: Project, name: string) {
  const example = toolPath(`examples/${name}`);
  rmSync(join(f.dir, "packages/local"), { recursive: true });
  cpSync(join(example, "packages"), join(f.dir, "packages/local"), { recursive: true });
  cpSync(join(example, "office.ts"), join(f.dir, "office.ts"));
  f.write("package.json", f.read("package.json").replace('"@fixture/local"', '"@example/local"'));
  f.cli(0, "install", "--resolve");
  expect(check(f)).toEqual({ status: 0, diagnostics: [] });
}
