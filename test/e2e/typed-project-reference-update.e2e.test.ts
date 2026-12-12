import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "../support/git.ts";
import { commitProject, standardProgram, typedProject } from "../support/typed-project.ts";

test("unreadable records and interrupted fetches leave no checkout; a later update can clone", async () => {
  using o = await typedProject();
  const repo = join(o.dir, "origin");
  git(["init", "-qb", "main", repo]);
  o.write("origin/document", "upstream");
  commitProject(repo);
  o.write("office.ts", standardProgram("", "", '{ references: { entries: [{ name: "manual", url: "../../origin" }] } }'));
  o.cli(0, "sync", "--packages");
  const record = ".office/data/references/resolved.json";
  const path = join(o.dir, record);
  const prior = o.read(record);
  rmSync(path);
  o.cli(0, "references", "update");
  mkdirSync(path);
  expect(o.cli(0, "references", "list")).toContain("manual\t../../origin\toffice.ts");
  expect(o.cli(1, "references", "update")).toContain(record);
  expect(existsSync(join(o.dir, "references/manual"))).toBe(false);
  rmSync(path, { recursive: true });
  o.write(record, prior);

  const marker = join(o.root, "fetched");
  const shim = join(o.bin, "git");
  writeFileSync(shim, `#!/bin/sh
set -eu
if [ "$1" != fetch ]; then exec /usr/bin/git "$@"; fi
/usr/bin/git "$@"
touch "${marker}"
while [ ! -f "${marker}.go" ]; do sleep 0.02; done
`, { mode: 0o755 });
  const child = Bun.spawn([o.exe, "--office", o.dir, "references", "update"], {
    cwd: o.dir, env: o.env, stdout: "ignore", stderr: "pipe",
  });
  try {
    for (let i = 0; i < 500 && !existsSync(marker) && child.exitCode === null; i++) {
      await Bun.sleep(20);
    }
    expect(existsSync(marker)).toBe(true);
    child.kill("SIGINT");
  } finally {
    writeFileSync(`${marker}.go`, "");
    await child.exited;
    rmSync(shim);
  }
  expect(child.exitCode, await new Response(child.stderr).text()).toBe(130);
  expect(readdirSync(join(o.dir, "references"))).toEqual([]);
  o.cli(0, "references", "update");
  expect(o.read("references/manual/document")).toBe("upstream");
}, 30_000);
