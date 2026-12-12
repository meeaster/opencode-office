import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { git } from "../support/git.ts";
import { commitProject, standardProgram, typedProject } from "../support/typed-project.ts";

test("fresh setup admits each access module before probing, then reads shipped and local sources before any content clone", async () => {
  using f = await typedProject({ withInstaller: true });
  const log = join(f.home, "git.log");
  const github = "https://github.com/example";
  const url = (name: string) => `${github}/${name}.git`;
  const work = join(f.root, "upstream");
  git(["init", "-q", "-b", "main", work]);
  mkdirSync(join(work, "review"));
  writeFileSync(join(work, "review/SKILL.md"), "---\nname: review\ndescription: Review\n---\n");
  const ref = commitProject(work);
  for (const name of ["handbook", "notes", "site"]) {
    git(["clone", "-q", "--bare", work, join(f.root, `github/${name}.git`)]);
  }
  writeFileSync(join(f.home, ".gitconfig"), `[url "file://${f.root}/github/"]\n\tinsteadOf = ${github}/\n`);
  writeFileSync(join(f.bin, "git"), `#!/bin/sh\necho "$*" >> "${log}"\nexec /usr/bin/git "$@"\n`, { mode: 0o755 });
  writeFileSync(join(f.bin, "docker"), `#!/bin/sh
case "$*" in info|"compose version"|"buildx version") exit 0;; *) exit 1;; esac
`, { mode: 0o755 });
  const state = join(f.home, ".local/share/office/studio");
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, "office-executor.env"), "EXECUTOR_TOKEN=fixture\n");
  Object.assign(f.env, { EXECUTOR_PORT: "1" });
  f.write("packages/local/index.ts", `
    import { Schema } from "effect";
    import { Package } from "@office/core/sdk";
    export const Mirrors = Package.declare(import.meta.url, {
      id: "mirrors", description: "Mirrored repositories", access: "./access.ts",
    }, Package.define({ settings: Schema.Struct({ url: Schema.String }) }));
  `);
  const site = { name: "site", description: "Website", url: url("site") };
  const local = { name: "diary", description: "Local only" };
  const select = (duplicate: boolean) => f.write("office.ts", standardProgram(`
    import { Skills } from "@office/core/skills";
    import { Repos } from "@office/core/repos";
    import { Mirrors } from "@fixture/local";
  `, `
    yield* Skills({ sources: [{ repo: "${url("handbook")}", ref: "${ref}", skills: [{ name: "review", path: "review" }] }] });
    yield* Repos({ entries: ${JSON.stringify([site, duplicate ? site : local])} });
    yield* Mirrors({ url: "${url("notes")}" });
  `));
  const setup = () => {
    writeFileSync(log, "");
    const output = f.cli(1, "setup");
    const calls = readFileSync(log, "utf8").split("\n").filter(line =>
      /\b(ls-remote|clone|fetch)\b/.test(line) && !line.includes("typed-seed/core"));
    return { output, calls };
  };

  select(false);
  const missing = setup();
  expect(missing.output).toContain("packages/local/access.ts");
  expect(missing.calls).toEqual([]);
  f.write("packages/local/access.ts", `
    import { Package } from "@office/core/sdk";
    export default Package.access(({ url }) => [{ name: "notes", url, access: "read-write" }]);
  `);
  select(true);
  const invalid = setup();
  expect(invalid.output).toContain("entries[1] (site): name is listed twice");
  expect(invalid.calls).toEqual([]);
  for (const path of ["repos", ".office/packages", ".office/runtime/settings.json"]) {
    expect(existsSync(join(f.dir, path))).toBe(false);
  }

  select(false);
  const { output, calls } = setup();
  expect(output).toContain("mirrors notes reads without a login, but agents can't push to it without one");
  expect(output).toContain("repos site reads without a login, but agents can't push to it without one");
  expect(output).not.toContain("handbook reads without a login, but agents can't push");
  expect(output + calls.join("\n")).not.toContain("diary");
  const firstClone = calls.findIndex(call => /\b(clone|fetch)\b/.test(call));
  expect(firstClone, output + calls.join("\n")).toBeGreaterThan(0);
  for (const name of ["handbook", "notes", "site"]) {
    const reads = calls.slice(0, firstClone).filter(call => call.endsWith(`ls-remote ${url(name)} HEAD`));
    expect(reads.some(call => call.includes("credential.helper=")), name).toBe(true);
    expect(reads.some(call => !call.includes("credential.helper=")), name).toBe(true);
  }
  expect(existsSync(join(f.dir, "repos/site/review/SKILL.md")), output).toBe(true);
}, 60_000);
