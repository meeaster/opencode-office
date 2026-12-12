import { expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lifecycleProject } from "./lifecycle-project.fixture.ts";

test("up publishes only the Executor address; passive token access survives a broken owner and refuses a terminal", async () => {
  using o = await lifecycleProject();
  const key = `fixture-key-${crypto.randomUUID()}`;
  const token = join(o.state, "office-executor.env");
  writeFileSync(token, `EXECUTOR_TOKEN=${key}\nEXECUTOR_ORGANIZATION=org\n`);
  o.sync();
  const trace = join(o.home, "trace.jsonl");
  Object.assign(o.env, { OFFICE_TRACE: trace });
  const up = o.cli(0, "up");
  expect(o.read(".opencode/office-executor.url")).toMatch(/^http:\/\/localhost:\d+\n$/);
  expect(existsSync(join(o.dir, ".opencode/office-executor.token"))).toBe(false);
  const leaked = readdirSync(o.dir, { recursive: true, withFileTypes: true }).some(entry =>
    entry.isFile() && readFileSync(join(entry.parentPath, entry.name)).includes(key));
  expect(leaked).toBe(false);
  o.write("office.ts", 'throw Error("broken owner");');
  expect(o.invoke("executor", "token")).toEqual({ status: 0, stdout: key, stderr: "" });
  const terminal = Bun.spawnSync(["/usr/bin/script", "-qec", `${o.exe} --office ${o.dir} executor token`, "/dev/null"], { cwd: o.dir, env: o.env });
  expect(terminal.exitCode).toBe(1);
  expect(terminal.stdout.toString()).toContain("piped to a program");
  expect(terminal.stdout.toString() + up + readFileSync(trace, "utf8")).not.toContain(key);
  rmSync(token);
  expect(o.invoke("executor", "token")).toEqual({ status: 1, stdout: "", stderr: expect.stringContaining("No recorded Executor token") });
}, 30_000);
