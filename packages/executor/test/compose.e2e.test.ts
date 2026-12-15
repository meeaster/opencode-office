import { expect, test } from "bun:test";
import { cpSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lifecycleProject } from "../../../test/e2e/lifecycle-project.fixture.ts";
import { fakeExecutor } from "./fake-executor.ts";

const read = (file: string) => readFileSync(file, "utf8");

async function project(id = "executor") {
  const f = await lifecycleProject();
  const server = fakeExecutor();
  const port = new URL(server.url).port;
  const imports = id === "executor" ? 'import { Executor } from "@office/core/executor";' : `import { Executor } from "./packages/local/${id}/declaration.ts";`;
  f.select([], { imports, before: `yield* Executor({ port: ${port} });` });
  const up = async (status: number, ...args: Array<string>) => {
    const child = Bun.spawn([f.exe, "--office", f.dir, "up", ...args], { cwd: f.dir, env: f.env, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
    expect(code, out + err).toBe(status);
    return out + err;
  };
  return {
    ...f, port, up,
    applied: join(f.state, "packages", id, "compose.yaml"),
    watermark: join(f.state, "data", id, "highest-version"),
    async [Symbol.asyncDispose]() {
      await server.stop();
      f[Symbol.dispose]();
    },
  };
}

test("a held image keeps its own watermark; upgrading backs up both volumes before replacing it", async () => {
  await using f = await project();
  f.sync();
  const current = f.read(".office/packages/executor/compose.yaml");
  const version = current.match(/executor-selfhost:([^@]+)/)![1];
  const older = "2.0.0-beta.9";
  const marker = join(f.home, "fail-backup");
  writeFileSync(join(f.bin, "docker"), `#!/bin/sh
echo "docker $*" >> "$HOME/calls"
if [ "$1" = volume ]; then echo "$5"; fi
if [ "$1" = run ] && [ -f "$HOME/fail-backup" ]; then exit 42; fi
`);
  await f.up(0);
  expect(read(f.applied)).toBe(current);
  expect(read(f.watermark).trim()).toBe(version);
  const old = current.replace(`:${version}@`, `:${older}@`).replace(/sha256:[a-f0-9]{64}/, `sha256:${"1".repeat(64)}`);
  writeFileSync(f.applied, old);
  writeFileSync(f.watermark, older);
  expect(await f.up(0)).toContain("running the applied compose files of packages executor");
  expect(read(f.applied)).toBe(old);
  expect(read(f.watermark).trim()).toBe(older);
  f.take();
  writeFileSync(marker, "");
  await f.up(1, "--upgrade");
  const failed = f.take().join("\n");
  expect(failed).toContain("office-studio_executor-data:/data:ro");
  expect(failed).not.toContain(" up -d ");
  expect(read(f.applied)).toBe(old);
  rmSync(marker);
  await f.up(0, "--upgrade");
  expect(f.take().filter(line => / stop executor|\/data:ro| up -d /.test(line))).toEqual([
    expect.stringContaining("stop executor"),
    expect.stringContaining("office-studio_executor-data:/data:ro"),
    expect.stringContaining("office-studio_executor-traces:/data:ro"),
    expect.stringContaining(" up -d "),
  ]);
  expect(read(f.applied)).toBe(current);
  expect(read(f.watermark).trim()).toBe(version);
  const newer = version.includes("-") ? version.split("-")[0] : `${Number(version.split(".")[0]) + 1}.0.0`;
  writeFileSync(f.watermark, newer);
  expect(await f.up(1, "--upgrade")).toContain(`this machine's Executor data was written by ${newer}; the selected executor package pins ${version}`);
  expect(f.take().filter(line => line.startsWith("docker "))).toEqual([]);
}, 20_000);

test("a renamed workspace copy provides commands and Compose, including native shutdown without an installation", async () => {
  await using f = await project("hub");
  const folder = "packages/local/hub";
  cpSync(join(import.meta.dir, ".."), join(f.dir, folder), { recursive: true, filter: path => path !== import.meta.dir });
  f.write(`${folder}/declaration.ts`, f.read(`${folder}/declaration.ts`).replace('id: "executor"', 'id: "hub"'));
  f.write(`${folder}/handles.ts`, f.read(`${folder}/handles.ts`).replace('id: "executor.apps"', 'id: "hub.apps"'));
  f.sync();
  expect(f.cli(1, "apps", "deploy")).toContain("Executor key missing");
  expect(await f.up(0)).toContain("package hub: Executor needs an office key");
  expect(f.take().join("\n")).toContain(`-f ${f.state}/packages/hub/include.yaml up`);
  expect(read(join(f.state, "packages/hub/settings.env"))).toContain(`EXECUTOR_PORT='${f.port}'`);
  expect(read(f.applied)).toBe(f.read(`${folder}/compose.yaml`));
  f.select([]);
  const modules = join(f.dir, "node_modules");
  const saved = join(f.root, "saved-modules");
  renameSync(modules, saved);
  expect(f.cli(1, "down")).toContain("package down hooks failed or skipped");
  expect(f.take().join("\n")).toContain(`${f.state}/packages/hub/include.yaml down`);
  renameSync(saved, modules);
  f.cli(0, "down");
  f.sync();
  expect(existsSync(f.applied)).toBe(false);
  expect(existsSync(f.watermark)).toBe(true);
  expect(f.cli(0, "up")).toContain("no containers");
  expect(f.take().filter(line => line.startsWith("docker "))).toEqual([]);
}, 20_000);
