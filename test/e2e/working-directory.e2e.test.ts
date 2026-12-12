import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runtime } from "../../src/build.ts";
import { standardProgram, typedProject } from "../support/typed-project.ts";
import { declaration } from "./package-command.fixture.ts";

// An end-to-end test spawns the compiled office many times; under a parallel run it gets 30s, not Bun's 5s.
setDefaultTimeout(30_000);

// A compiled executable reads bunfig.toml and .env from the folder it runs in unless the build turns
// that off. Neither may run code or set variables before office's own code does, nor may the
// folder's package.json, which office's build reads.
const root = mkdtempSync(join(tmpdir(), "office-working-directory-"));
const folder = join(root, "folder");
const ran = join(root, "preload-ran");

afterAll(() => rmSync(root, { recursive: true, force: true }));

beforeAll(() => {
  mkdirSync(folder);
  writeFileSync(join(folder, "preload.ts"), `require("node:fs").writeFileSync(${JSON.stringify(ran)}, "ran");\n`);
  writeFileSync(join(folder, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
  writeFileSync(join(folder, ".env"), "OFFICE_PROBE_FROM_DOTENV=loaded\n");
  // The compiled office reads package.json files (for packages' exports); the folder's own changes nothing.
  writeFileSync(join(folder, "package.json"), JSON.stringify({ name: "folder", type: "commonjs", main: "./preload.ts", imports: { "#preload": "./preload.ts" } }));
});

const runIn = (exe: string, args: Array<string> = []) => Bun.spawnSync([exe, ...args], { cwd: folder, env: { PATH: process.env.PATH, HOME: root } });

/** A probe compiled with `options`: it prints whether the folder's .env reached it. */
async function probe(name: string, options: Partial<typeof runtime>) {
  const entry = join(root, `${name}.ts`);
  const outfile = join(root, name);

  writeFileSync(entry, "console.log(process.env.OFFICE_PROBE_FROM_DOTENV ?? 'unset');\n");
  const result = await Bun.build({ entrypoints: [entry], compile: { outfile, ...options } });

  if (!result.success) {
    throw new AggregateError(result.logs, "probe build failed");
  }

  return outfile;
}

test("without the runtime options, a compiled executable runs the folder's preload and reads its .env", async () => {
  rmSync(ran, { force: true });
  const out = runIn(await probe("control", {}));

  expect(out.stdout.toString().trim()).toBe("loaded");
  expect(existsSync(ran)).toBe(true);
}, 60_000);

test("with office's runtime options, the folder's preload doesn't run and its .env isn't read", async () => {
  rmSync(ran, { force: true });
  const out = runIn(await probe("guarded", runtime));

  expect(out.stdout.toString().trim()).toBe("unset");
  expect(existsSync(ran)).toBe(false);
}, 60_000);

test("the compiled launcher and installed command ignore an outside folder's preload, environment and package", async () => {
  using f = await typedProject();
  rmSync(ran, { force: true });
  const version = runIn(f.exe, ["--version"]);
  expect(version.exitCode).toBe(0);
  expect(version.stdout.toString()).toStartWith("office ");
  expect(existsSync(ran)).toBe(false);

  f.write("packages/local/index.ts", declaration("probe", `{
    commands: { "probe cwd": { summary: "Report the worker environment", result: ({ office }) =>
      Effect.succeed(JSON.stringify([office.dir, process.cwd(), process.env.OFFICE_PROBE_FROM_DOTENV ?? "unset"])) } }
  }`));
  f.write("office.ts", standardProgram('import Probe from "@fixture/local";', "yield* Probe();"));
  const result = Bun.spawnSync([f.exe, "--office", f.dir, "probe", "cwd"], { cwd: folder, env: f.env });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(result.stdout.toString()).toBe(JSON.stringify([f.dir, "/", "unset"]) + "\n");
  expect(result.stderr.toString()).toBe("");
  expect(existsSync(ran)).toBe(false);
});
