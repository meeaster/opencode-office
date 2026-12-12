import { expect, setDefaultTimeout, test } from "bun:test";
import { readdirSync, existsSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { Result } from "effect";
import { parseReceipts, receiptsFile, sha256 } from "../../packages/seeds/store.ts";
import { standardProgram, typedProject } from "../support/typed-project.ts";
import { declaration } from "./package-command.fixture.ts";

setDefaultTimeout(30_000);

test("package handler errors print one line on stderr and exit 1", async () => {
  using f = await typedProject();
  const { root, exe, dir, env, cli } = f;
  f.write("office.ts", standardProgram('import { Skills } from "@office/core/skills"; import { Executor } from "@office/core/executor";', "yield* Skills(); yield* Executor();"));
  cli(0, "sync", "--packages");

  for (const [args, message] of [
    [["cron", "run", "nope"], "cron nope: not enabled for this office; see office cron list"],
    [["cron", "list", "extra"], "usage: office cron list"],
    [["skills", "list", "x"], "usage: office skills list"],
    [["apps", "deploy", "extra"], "usage: office apps deploy [--verbose]"],
    [["apps", "adopt"], "usage: office apps adopt <catalog-id>"],
    [["seeds", "diff", "one", "two"], "usage: office seeds diff [<path>]: one path at most, not 2"],
    [["seeds", "settle"], "usage: office seeds settle <path>: exactly one path, not 0"],
    [["references", "list", "extra"], "office references list takes no arguments, not extra"],
  ] satisfies Array<[Array<string>, string]>) {
    const result = Bun.spawnSync([exe, "--office", dir, ...args], { cwd: root, env });

    expect({ status: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() }).toEqual({
      status: 1, stdout: "", stderr: `office: ${message}\n`,
    });
  }
});

test("a package handler's error naming two problems fits on one stderr line", async () => {
  using f = await typedProject();
  const { root, exe, dir, env, cli } = f;
  const scripts = ["one.sh", "two.sh"];
  f.write("office.ts", standardProgram("", "", `{ cron: { jobs: {
    one: { schedule: "@daily", script: "one.sh" }, two: { schedule: "@daily", script: "two.sh" },
  } } }`));

  for (const script of scripts) {
    f.write(script, "true\n");
  }
  cli(0, "sync", "--packages");

  for (const script of scripts) {
    rmSync(join(dir, script));
  }

  const result = Bun.spawnSync([exe, "--office", dir, "cron", "list"], { cwd: root, env });
  const errors = scripts.map(script => `cron office.${script.slice(0, -3)}: ${script} must be an existing regular script inside the office folder, with no symlink`);

  expect({ status: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() }).toEqual({
    status: 1, stdout: "", stderr: `office: ${errors.join("; ")}\n`,
  });
});

test("the seeds commands office prints for paths that look like options run as printed, each on its own path in this office", async () => {
  using f = await typedProject();
  const { dir, env, cli, root } = f;
  symlinkSync(f.exe, join(f.bin, "office"));
  const paths = ["--help", "--office=elsewhere", "--"];
  const declare = (text: string) => f.write("packages/local/index.ts", declaration("flags", `{setup: c => Effect.all([${paths.map(path => `seeds.add(c,{destination:${JSON.stringify(path)},text:${JSON.stringify(text)}})`).join(",")}], {discard: true})}`, 'import {seeds} from "@office/core/seeds/handles";', ["seeds"]));
  const receipts = () => Object.fromEntries(Result.getOrThrow(parseReceipts(f.read(receiptsFile))));

  /** Runs a printed command line through the shell, from the office's folder, as the owner would paste it. */
  const shell = (line: string) => {
    const result = Bun.spawnSync(["/bin/sh", "-c", line], { cwd: dir, env });
    const output = result.stdout.toString() + result.stderr.toString();

    expect(result.exitCode, output).toBe(0);

    return output;
  };

  declare("v1\n");
  f.write("office.ts", standardProgram('import Flags from "@fixture/local";', "yield* Flags();"));
  cli(0, "sync");

  for (const path of paths) {
    f.write(path, "the owner's\n");
  }
  declare("v2\n");
  const synced = cli(0, "sync");
  const rootEntries = readdirSync(root).sort();

  for (const path of paths) {
    const diff = new RegExp(`pending ${path}: .*; (office seeds diff .*)$`, "m").exec(synced)?.[1];

    expect(diff).toBe(`office seeds diff -- ${path}`);
    const shown = shell(diff!);

    expect(shown).toContain("What you changed (the seed office laid down → your file):");
    const settle = /^ {2}(office seeds settle .*)$/m.exec(shown)?.[1];

    expect(settle).toBe(`office seeds settle -- ${path}`);
    const before = receipts();

    expect(shell(settle!)).toStartWith(`settled ${path}: recorded package flags's seed`);
    expect(receipts()).toEqual({ ...before, [path]: { package: "flags", sha256: sha256("v2\n") } });
    expect(f.read(path)).toBe("the owner's\n");
  }

  // Nothing reached the CLI as an option: no other office was looked for or made.
  expect(existsSync(join(dir, "elsewhere"))).toBe(false);
  expect(readdirSync(root).sort()).toEqual(rootEntries);
}, 60_000);
