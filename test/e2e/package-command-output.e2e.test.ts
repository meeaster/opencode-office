import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { noise, office } from "./package-command-output.fixture.ts";

setDefaultTimeout(30_000);

// More than a pipe holds; the result travels through one.
const large = `${"x".repeat(1 << 20)}\n`;

test("the source launcher keeps a noisy result separate and discards it on failure", async () => {
  using f = await office();
  expect(f.streams("source", ["probe", "text", "exact"], { NOISY_LATE: "1" })).toEqual({
    status: 0, stdout: "one\ntwo", stderr: `${noise}handler log\nlate log\nlate write\nlate helper\n`,
  });
  expect(f.streams("source", ["probe", "text", "status"])).toEqual({ status: 23, stdout: "", stderr: `${noise}handler log\n` });
});

test("a result is all of standard output, whatever package code prints while gathering and after", async () => {
  using f = await office();
  const late = { NOISY_LATE: "1" };
  // Nothing a command does needs a temporary folder.
  const missing = { TMPDIR: join(f.home, "missing") };
  const after = "handler log\nlate log\nlate write\nlate helper\n";
  let count = f.setups();

  // An exact result is written as it is; any other gets a newline when it has none.
  for (const [kind, stdout] of [["lines", "one\ntwo\n"], ["terminated", "one\ntwo\n"], ["empty", ""], ["exact", "one\ntwo"]]) {
    expect(f.streams("compiled", ["probe", "text", kind], late)).toEqual({ status: 0, stdout, stderr: noise + after });
    expect(f.setups()).toBe(++count);
  }

  expect(f.streams("compiled", ["probe", "text", "large"], missing)).toEqual({ status: 0, stdout: large, stderr: `${noise}handler log\n` });
  expect(f.setups()).toBe(++count);

  for (const [kind, message] of [["fail", "result failed"], ["number", "probe text: its result must be text: Expected string"]]) {
    const failed = f.streams("compiled", ["probe", "text", kind]);

    expect({ status: failed.status, stdout: failed.stdout }).toEqual({ status: 1, stdout: "" });
    expect(failed.stderr).toBe(`${noise}handler log\noffice: ${message}\n`);
    expect(f.setups()).toBe(++count);
  }

  // A result returned, more than a pipe holds, then the reader failed: its own exit status, or a throw after the handler.
  expect(f.streams("compiled", ["probe", "text", "status"])).toEqual({ status: 23, stdout: "", stderr: `${noise}handler log\n` });
  expect(f.setups()).toBe(++count);
  const thrown = f.streams("compiled", ["probe", "text", "lines"], { NOISY_FAIL: "1" });

  expect({ status: thrown.status, stdout: thrown.stdout }).toEqual({ status: 1, stdout: "" });
  expect(thrown.stderr).toStartWith(`${noise}handler log\n`);
  expect(thrown.stderr).toContain("late failure");
  expect(f.setups()).toBe(++count);

  const unknown = f.streams("compiled", ["probe", "nope"]);

  expect({ status: unknown.status, stdout: unknown.stdout }).toEqual({ status: 2, stdout: "" });
  expect(unknown.stderr).toStartWith(noise);
  expect(unknown.stderr).toContain('office: Unknown subcommand "probe nope" for "office"');
  expect(f.setups()).toBe(++count);

  const help = f.streams("compiled", ["--help"], missing);

  expect({ status: help.status, stderr: help.stderr }).toEqual({ status: 0, stderr: noise });
  expect(help.stdout).toStartWith("usage: office");
  expect(help.stdout).toContain("up [--upgrade]");
  expect(help.stdout).toContain("install [--resolve]");
  expect(help.stdout).toContain("  probe text <kind>    Returns text\n  probe act    Runs a script\n");
  expect(f.setups()).toBe(count + 1);
});

test("the compiled worker strips startup options before a package starts a process", async () => {
  using f = await office();
  const args = ["probe", "text", "bun-options"];

  for (const [env, options] of [[{ BUN_OPTIONS: "--smol" }, "unset"], [{ BUN_OPTIONS: "" }, "unset"], [{}, "unset"]] as const) {
    expect(f.streams("compiled", args, env)).toEqual({ status: 0, stdout: `${options}\nunset\n`, stderr: `${noise}handler log\n` });
  }
});

test("an ordinary command keeps its SIGINT handler while a descendant still holds its result pipe", async () => {
  using f = await office();
  const gate = join(f.home, "result-gate");
  const pidFile = join(f.dir, "reader-pid");
  const child = Bun.spawn([f.exe, "--office", f.dir, "probe", "text", "hold-result"], { cwd: f.root, env: f.env({ RESULT_GATE: gate }), stdout: "pipe", stderr: "pipe" });
  const output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);

  try {
    for (let attempt = 0; attempt < 300 && child.exitCode === null; attempt++) {
      if (existsSync(pidFile) && !existsSync(join("/proc", readFileSync(pidFile, "utf8")))) {
        break;
      }
      await Bun.sleep(20);
    }

    expect(existsSync(pidFile)).toBe(true);
    expect(existsSync(join("/proc", readFileSync(pidFile, "utf8")))).toBe(false);
    expect(child.exitCode).toBeNull();
    child.kill("SIGINT");
    writeFileSync(gate, "");
    expect(await child.exited).toBe(0);
    expect(await output).toEqual(["buffered result\n", `${noise}handler log\n`]);
  } finally {
    writeFileSync(gate, "");

    if (child.exitCode === null) {
      child.kill();
    }
  }
});
