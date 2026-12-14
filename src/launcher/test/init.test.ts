import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expectOfficeError, failureOf, run } from "../../../test/support/effect.ts";
import { toolPath } from "../../tool.ts";
import { init } from "../init.ts";

test("init creates an uninstalled typed office with its native starter assets on main", async () => {
  const parent = mkdtempSync(join(tmpdir(), "init-"));
  try {
    const { dir } = await run(init(join(parent, "My Studio")));
    const read = (file: string) => readFileSync(join(dir, file), "utf8");
    expect(read(".git/HEAD").trim()).toBe("ref: refs/heads/main");
    expect(JSON.parse(read("package.json"))).toMatchObject({
      name: "my-studio",
      office: { format: 1 },
      dependencies: { "@office/core": "git+https://github.com/meeaster/opencode-office.git#main" },
    });
    expect(read("office.ts")).toContain('name: "my-studio"');
    expect(read("AGENTS.md")).toContain("my-studio");
    expect(read("pnpm-workspace.yaml")).toContain("minimumReleaseAge: 4320");
    for (const file of [".gitignore", ".opencode/opencode.jsonc", "machine.mise.toml", "mise.toml", "executor-apps/opencode/index.ts", "executor-apps/opencode/office.ts"]) {
      expect(read(file)).toBe(readFileSync(toolPath(`template/office/${file}`), "utf8"));
    }
    for (const file of ["office.yaml", "office.lock", "pnpm-lock.yaml", "node_modules", ".office"]) {
      expect(existsSync(join(dir, file))).toBe(false);
    }
  } finally {
    rmSync(parent, { recursive: true });
  }
});

test("init rejects unsafe names and occupied destinations before writing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "init-"));
  try {
    expectOfficeError(await failureOf(init(dir, 'x" + run() + "')), "--name");
    expect(readdirSync(dir)).toEqual([]);
    writeFileSync(join(dir, "office.ts"), 'throw new Error("must not run")');
    expectOfficeError(await failureOf(init(dir, "studio")), "not empty");
    expect(readdirSync(dir)).toEqual(["office.ts"]);
    expect(readFileSync(join(dir, "office.ts"), "utf8")).toBe('throw new Error("must not run")');
  } finally {
    rmSync(dir, { recursive: true });
  }
});
