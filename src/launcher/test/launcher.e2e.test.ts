import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { run } from "../../../test/support/effect.ts";
import { compile } from "../../build.ts";
import { toolPath } from "../../tool.ts";
import { verifyInstallation } from "../../project/install.ts";
import { sha256 } from "../../lib/hash.ts";
import { recordCompose } from "../../features/recovery/native.ts";
import { savePrivate } from "../records.ts";
import { installedTree } from "./project.fixture.ts";

setDefaultTimeout(30_000);

const parent = mkdtempSync(join(tmpdir(), "compiled-init-"));
const outfile = join(parent, "typed-office");
const checkout = [toolPath("bin/office")];
const binary = [outfile];
const env = { ...process.env, OFFICE_MACHINE_DIR: join(parent, "machine"), PATH: join(parent, "bin") + ":" + process.env.PATH };
const runIn = (cmd: Array<string>, args: Array<string>, cwd = parent) => {
  const result = Bun.spawnSync([...cmd, ...args], { cwd, env });
  return { status: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
};

beforeAll(async () => {
  await run(compile(outfile));
  writeFileSync(join(parent, "bunfig.toml"), 'preload = ["./unexpected.ts"]');
  writeFileSync(join(parent, "unexpected.ts"), 'throw new Error("launcher loaded owner code")');
  writeFileSync(join(parent, ".env"), "OFFICE_ENV_PROBE=leaked");
});
afterAll(() => rmSync(parent, { recursive: true }));

const tree = (dir: string) => readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile())
  .map(entry => join(entry.parentPath, entry.name).slice(dir.length + 1))
  .filter(file => !file.startsWith(".git/"))
  .sort();

test("compiled and source launchers start cleanly and write identical starter files", () => {
  const source = join(parent, "source");
  const compiled = join(parent, "compiled");
  mkdirSync(compiled);
  for (const cmd of [checkout, binary]) {
    expect(runIn(cmd, ["--version"]).stdout).toContain("launcher protocols: 1");
    expect(runIn(cmd, ["--help"]).stdout).toContain("install [--resolve]");
    expect(runIn(cmd, ["up", "--help"])).toMatchObject({ status: 0, stdout: expect.stringContaining("up [--upgrade]") });
  }
  expect(runIn(binary, ["init", compiled, "--name", "studio"])).toMatchObject({ stderr: "", status: 0 });
  expect(runIn(checkout, ["init", source, "--name", "studio"])).toMatchObject({ stderr: "", status: 0 });
  const files = tree(source);
  expect(files).toContain(".gitignore");
  expect(files).toContain("test/plugin-host/package.json");
  expect(tree(compiled)).toEqual(files);
  for (const file of files) {
    expect(readFileSync(join(compiled, file))).toEqual(readFileSync(join(source, file)));
  }
});

test("only an explicit install authorizes imports; both launchers preserve the worker's channels and argv", async () => {
  const dir = join(parent, "project");
  expect(runIn(binary, ["init", dir]).status).toBe(0);
  const core = await installedTree(parent, dir);
  const marker = join(dir, "imported");
  const nested = join(dir, "nested");
  mkdirSync(nested);
  expect(runIn(binary, ["install"], nested).stderr).toContain("office install --office");
  expect(runIn(checkout, ["--help"], nested)).toMatchObject({ status: 1, stdout: expect.stringContaining("Usage: office") });
  expect(existsSync(marker)).toBe(false);
  expect(runIn(binary, ["install", "--office", dir])).toMatchObject({ status: 0, stderr: "" });
  expect(runIn(binary, ["packages", "update", "@unknown/collection"], nested).stderr).toContain("not a floating root Git collection");
  expect(existsSync(marker)).toBe(false);
  expect(JSON.parse(runIn(binary, ["verified"], nested).stdout)).toEqual({
    protocol: 1, installation: await run(verifyInstallation(dir)),
  });
  const args = ["show", "--office", dir, "a b", "", "--", "--office", "literal", "--help"];
  for (const cmd of [checkout, binary]) {
    const result = runIn(cmd, args);
    expect(result).toMatchObject({ status: 0, stderr: "import noise\n" });
    expect(JSON.parse(result.stdout)).toEqual({ dir, args, cwd: "/", peer: "real" });
    expect(runIn(cmd, ["fail"], nested)).toEqual({ status: 17, stdout: "", stderr: "import noise\n" });
    expect(runIn(cmd, ["stream"], nested).stdout).toBe("live\n");
    expect(runIn(cmd, ["large"], nested).stdout).toBe("x".repeat(262_144));
    const launcher = runIn(cmd, ["launcher"], nested);
    expect(launcher.status).toBe(0);
    expect(runIn([launcher.stdout.trim()], ["--version"]).stdout).toContain("launcher protocols: 1");
  }
  rmSync(marker);
  const file = join(core, "package.json");
  writeFileSync(file, readFileSync(file, "utf8").replace('"officeLauncherProtocol":1', '"officeLauncherProtocol":2'));
  expect(runIn(binary, ["show"], nested).stderr).toContain("requires launcher protocol 2");
  expect(existsSync(marker)).toBe(false);
});

test("SIGINT reaches a blocked core import before the installed handler starts", async () => {
  const dir = join(parent, "interrupt");
  expect(runIn(binary, ["init", dir]).status).toBe(0);
  await installedTree(parent, dir);
  expect(runIn(binary, ["install", "--office", dir]).status).toBe(0);
  const child = Bun.spawn([outfile, "hang"], { cwd: dir, env, stdout: "pipe", stderr: "pipe" });
  try {
    const ready = await child.stderr.getReader().read();
    expect(new TextDecoder().decode(ready.value)).toContain("import noise");
    child.kill("SIGINT");
    expect(await child.exited).toBe(130);
  } finally {
    if (child.exitCode === null) {
      child.kill();
    }
  }
});

test("refresh updates first; applied routes use synced identity and passive reads survive removing modules", async () => {
  const dir = join(parent, "passive");
  const state = join(parent, "state");
  mkdirSync(state);
  expect(runIn(binary, ["init", dir]).status).toBe(0);
  const core = await installedTree(parent, dir);
  expect(runIn(binary, ["install", "--office", dir]).status).toBe(0);
  const entry = join(core, "cli.ts");
  writeFileSync(entry, `if (!require("node:fs").existsSync(${JSON.stringify(join(dir, "updated"))})) throw new Error("import before update");\n` + readFileSync(entry, "utf8"));
  expect(runIn(binary, ["refresh"], dir)).toMatchObject({ status: 0, stderr: "import noise\n" });
  const { graph, coreRevision } = await run(verifyInstallation(dir));
  const office = { dir, state, name: "passive" };
  const applied = {
    format: 1, root: dir, phase: "complete", graph, coreRevision, identity: { name: office.name }, office: { state }, packages: [],
  };
  await run(savePrivate(dir, "applied", applied));
  writeFileSync(join(dir, "package.json"), "broken");
  writeFileSync(join(dir, "office.ts"), 'throw new Error("must not evaluate")');
  const args = ["--office", dir, "applied", "cron", "run", "office.job"];
  expect(JSON.parse(runIn(binary, args).stdout).args).toEqual(args.slice(2));
  await run(savePrivate(dir, "applied", { ...applied, graph: "b".repeat(64) }));
  expect(runIn(binary, args).stderr).toContain("differs from the applied graph");
  await run(savePrivate(dir, "applied", applied));
  rmSync(join(dir, "node_modules"), { recursive: true });
  mkdirSync(join(dir, ".office/runtime"), { recursive: true });
  writeFileSync(join(dir, ".office/runtime/settings.json"), JSON.stringify({ packages: { example: { count: 7 } } }));
  writeFileSync(join(state, "office-executor.env"), "EXECUTOR_TOKEN=synthetic=key\n", { mode: 0o600 });
  const runPassive = (...words: Array<string>) => runIn(binary, ["--office", dir, ...words]);
  expect(runPassive("executor", "token")).toEqual({ status: 0, stdout: "synthetic=key", stderr: "" });
  expect(JSON.parse(runPassive("settings", "get", "example").stdout)).toEqual({ count: 7 });
  const status = runPassive("status", "--json");
  expect(status.stdout).not.toContain("synthetic");
  expect(JSON.parse(status.stdout).synced).toContain("complete");
  const file = join(state, "base.yaml");
  writeFileSync(file, "services: {}\n");
  const log = join(parent, "docker.log");
  writeFileSync(join(parent, "bin/docker"), `#!/bin/sh
echo "$*" >> "${log}"
case "$1" in ps) echo child;; network) [ "$2" != ls ] || echo spawned;; volume) echo persistent;; esac
exit 0\n`, { mode: 0o755 });
  await run(recordCompose(office, ["compose", "-p", "office-passive", "-f", file, "up", "-d"],
    { OFFICE_EXECUTOR_IMAGE: "executor@sha256:fixture" }, ["owner=office-passive-test"]));
  const saved = join(state, "compose", sha256(readFileSync(file)), "compose.yaml");
  rmSync(file);
  writeFileSync(join(state, "managed-opencode.wanted"), "yes");
  const down = runPassive("down");
  expect(down.status).toBe(1);
  expect(down.stderr).toContain("package down hooks failed or skipped");
  expect(existsSync(join(state, "managed-opencode.wanted"))).toBe(false);
  const calls = readFileSync(log, "utf8");
  expect(calls).toContain(`rm --force -- child\ncompose -p office-passive -f ${saved} down\nnetwork rm -- spawned`);
  expect(calls).not.toContain("volume rm");
});
