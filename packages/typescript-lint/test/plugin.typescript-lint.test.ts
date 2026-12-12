import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";

import type { Skill } from "@opencode/plugin/effect";
import { Effect, Logger } from "effect";

import { shippedFile, toolFiles } from "../../../src/tool.ts";
import { run } from "../../../test/support/effect.ts";
import { officePlugin, skillEditor } from "../../../test/support/plugin-office.fixture.ts";
import type { Host } from "../plugin/index.ts";

const launcher = resolve(import.meta.dir, "../skills/typescript-lint/scripts/typescript-lint.mjs");
// The repository's pinned oxlint and tsrs, which stand in for the office's.
const tools = resolve(import.meta.dir, "../../../node_modules/.bin");
const scratch = mkdtempSync(join(tmpdir(), "typescript-lint-"));
const fixtures = join(scratch, "fixtures");
// The launcher's TMPDIR, which must be empty after every run.
const temp = join(scratch, "temp");
// oxlint and tsrs-lint each take every core by default, which starves the suite's parallel files.
const quiet = { RAYON_NUM_THREADS: "1", GOMAXPROCS: "1" };

function write(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** Every fixture file and its bytes, to show a run changed nothing. */
function snapshot(folder: string): Map<string, string> {
  return new Map(readdirSync(folder, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => {
    const path = join(entry.parentPath, entry.name);

    return [path, readFileSync(path, "latin1")];
  }));
}

let before: Map<string, string>;

beforeAll(() => {
  mkdirSync(temp, { recursive: true });

  const source = [
    "export async function load(): Promise<number> {",
    "  return 1;",
    "}",
    "",
    "export function start(value: number, name: string): boolean {",
    "  load();",
    "",
    "  return value == 2 || Reflect.get({ name }, \"name\") === name;",
    "}",
    "",
  ].join("\n");

  write(join(fixtures, "typed/tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true, target: "es2022", module: "nodenext" }, include: ["src"] }));
  mkdirSync(join(fixtures, "typed/node_modules"));
  write(join(fixtures, "typed/src/index.ts"), source);
  write(join(fixtures, "loose/loose.ts"), source);
  write(join(fixtures, "loose/page.html"), "<script>if (a == 1) {}</script>\n");

  // Each of the target's own configurations turns off what the preset reports.
  const off = { rules: { eqeqeq: "off", "no-console": "off", curly: "off" } };

  write(join(fixtures, "own/.oxlintrc.json"), JSON.stringify(off));
  write(join(fixtures, "own/oxlint.config.ts"), `export default ${JSON.stringify(off)};\n`);
  write(join(fixtures, "own/nested/.oxlintrc.json"), JSON.stringify(off));
  write(join(fixtures, "own/main.js"), "export function check(value) {\n  if (value == 1) console.log(value);\n}\n");
  write(join(fixtures, "own/nested/inner.js"), "export function check(value) {\n  if (value == 1) console.log(value);\n}\n");

  for (const folder of ["scripts", "bin", "src"]) {
    write(join(fixtures, `logging/${folder}/x.ts`), "console.log(\"done\");\n\nexport {};\n");
  }

  write(join(fixtures, "loose/escape.ts"), "export const escape = /\\u001B\\[0m/u;\n");
  write(join(fixtures, "effect/chain.ts"), "export const fallback = Promise.resolve(1).catch(() => 0);\n");
  write(join(fixtures, "effect/store.ts"), "export const makeStore = () => new Map<string, number>();\n");
  write(join(fixtures, "effect/tagged.ts"), [
    "import { Effect } from \"effect\";",
    "",
    "import { makeStore } from \"./store.ts\";",
    "",
    "type Shape = { readonly _tag: \"Circle\"; readonly radius: number } | { readonly _tag: \"Square\"; readonly side: number };",
    "",
    "export const circle: Shape = { _tag: \"Circle\", radius: 1 };",
    "",
    "export function area(shape: Shape): number {",
    "  if (shape._tag === \"Circle\") return shape.radius;",
    "",
    "  return shape.side;",
    "}",
    "",
    "export const recover = Effect.fail({ _tag: \"NotFound\" as const }).pipe(",
    "  Effect.catch((error) => (error._tag === \"NotFound\" ? Effect.succeed(0) : Effect.die(error))),",
    ");",
    "",
    "export const store = makeStore();",
    "",
  ].join("\n"));

  write(join(fixtures, "effect/service.ts"), [
    "export const Clock = { use: (read: (now: number) => number) => read(Date.now()) };",
    "",
    "export function later(): number {",
    "  return Clock.use(now => now + 1);",
    "}",
    "",
  ].join("\n"));
  write(join(fixtures, "effect/view.tsx"), [
    "import { useState } from \"react\";",
    "",
    "export function View({ open }: { readonly open: boolean }) {",
    "  if (open) {",
    "    useState(0);",
    "  }",
    "",
    "  return null;",
    "}",
    "",
  ].join("\n"));

  spawnSync("git", ["init", "--quiet", join(fixtures, "repo")]);
  write(join(fixtures, "repo/.gitignore"), "ignored/\n");
  write(join(fixtures, "repo/ignored/generated.js"), "export const same = 1 == 1;\n");

  before = snapshot(fixtures);
});

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function lint(args: Array<string>, path = [tools, process.env.PATH].join(delimiter)) {
  const result = spawnSync("node", [launcher, ...args], { cwd: fixtures, encoding: "utf8", env: { ...process.env, ...quiet, PATH: path, TMPDIR: temp } });

  expect(readdirSync(temp)).toEqual([]);

  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

test("offices get the skill's script and vendored code, without the package's tests", async () => {
  const files = (await run(toolFiles("packages/typescript-lint"))).filter(shippedFile);

  expect(files).toContain("skills/typescript-lint/SKILL.md");
  expect(files).toContain("skills/typescript-lint/scripts/typescript-lint.mjs");
  expect(files).toContain("skills/typescript-lint/vendor/packages/@cloudflare/oxlint-config/index.js");
  expect(files).toContain("skills/typescript-lint/vendor/packages/@nkzw/oxlint-config/quality/LICENSE");
  expect(files).toContain("skills/typescript-lint/vendor/effect/index.js");
  expect(files).toContain("plugin/index.ts");
  expect(files.filter(file => file.startsWith("test/"))).toEqual([]);
});

test("the plugin registers the installed SKILL.md, and keeps the last good skill when it can't be read", async () => {
  const office = join(scratch, "office");
  const plugin = await officePlugin<Host>("typescript-lint", office, { "typescript-lint": {} });
  const path = join(office, ".office/packages/typescript-lint/skills/typescript-lint/SKILL.md");
  const text = readFileSync(path, "utf8");
  const transforms: Array<() => void> = [];
  const skills: Array<Skill.Info> = [];
  const logs: Array<string> = [];
  const logger = Logger.make(({ message }) => { logs.push(String(message)); });

  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    yield* plugin.effect({
      skill: {
        transform: callback => Effect.sync(() => {
          transforms.push(() => callback(skillEditor(skill => { skills.push(skill); })));

          return { dispose: Effect.void };
        }),
      },
    });

    transforms[0]();
    expect(skills).toHaveLength(1);
    expect<string>(skills[0].id).toBe("typescript-lint");
    expect<string>(skills[0].path).toBe(path);
    expect(skills[0].description).toStartWith("Lints JavaScript and TypeScript files read-only");
    expect(`---\nname: typescript-lint\ndescription: ${skills[0].description}\n---\n${skills[0].content}`).toBe(text);
    expect(existsSync(join(dirname(skills[0].path), "scripts/typescript-lint.mjs"))).toBe(true);
    expect(logs).toEqual([]);

    rmSync(path);
    transforms[0]();
    expect(skills[1]).toEqual(skills[0]);
    writeFileSync(path, "no front matter\n");
    transforms[0]();
    expect(skills).toHaveLength(3);
    expect(skills[2]).toEqual(skills[0]);
    expect(logs).toHaveLength(2);
    expect(logs[0]).toStartWith("typescript-lint plugin: cannot read typescript-lint:");
    expect(logs[0]).toContain("ENOENT");
    expect(logs[1]).toContain("needs front matter with a description");
  }).pipe(Effect.provide(Logger.layer([logger])))));
});

test("--help prints the usage and succeeds", () => {
  expect(lint(["--help"])).toEqual({ status: 0, output: "Usage: typescript-lint.mjs <target-path>... [--effect]\n" });
});

test("a project gets the preset's findings, type-aware ones included", () => {
  const { status, output } = lint(["typed/src/index.ts"]);

  expect(status).toBe(1);
  expect(output).toContain("eslint(eqeqeq)");
  expect(output).toContain("quality(no-reflect-get)");
  expect(output).toContain("typescript(no-floating-promises)");
  expect(output).not.toContain("type-aware rules are off");
});

test("a loose file outside any project runs without type information, and says so", () => {
  const { status, output } = lint(["loose/loose.ts"]);

  expect(status).toBe(1);
  expect(output).toContain("typescript-lint: loose/loose.ts: no tsconfig.json in or above it, so type-aware rules are off for it\n");
  expect(output).toContain("eslint(eqeqeq)");
  expect(output).not.toContain("no-floating-promises");
});

test("a typed and an untyped target in one call each get their own run", () => {
  const { status, output } = lint(["loose/loose.ts", "typed/src/index.ts"]);

  expect(status).toBe(1);
  expect(output.match(/no-floating-promises/g)).toHaveLength(1);
  expect(output.match(/eslint\(eqeqeq\)/g)).toHaveLength(2);
});

test("--effect turns on the four Effect rules", () => {
  const { status, output } = lint(["effect/tagged.ts", "--effect"]);

  expect(status).toBe(1);

  for (const rule of ["no-manual-effect-error-tag", "no-manual-tag-comparison", "no-manual-tagged-construction", "no-service-constructor-imports"]) {
    expect(output).toContain(`effect(${rule})`);
  }

  expect(lint(["effect/tagged.ts"]).output).not.toContain("effect(");
});

test("--effect leaves Effect's Service.use out of React's rules-of-hooks in non-JSX files, and JSX files keep it", () => {
  expect(lint(["effect/service.ts"]).output).toContain("rules-of-hooks");
  expect(lint(["effect/service.ts", "--effect"])).toEqual({ status: 0, output: expect.not.stringContaining("rules-of-hooks") });
  expect(lint(["effect/view.tsx", "--effect"]).output).toContain("rules-of-hooks");
});

test("--effect turns prefer-top-level-await off, which reads a module-level Effect.catch as a promise chain", () => {
  expect(lint(["effect/chain.ts"]).output).toContain("prefer-top-level-await");
  expect(lint(["effect/chain.ts", "--effect"])).toEqual({ status: 0, output: expect.not.stringContaining("prefer-top-level-await") });
});

test("console output is allowed in scripts and bin folders only", () => {
  const { status, output } = lint(["logging"]);

  expect(status).toBe(1);
  expect(output).toContain("logging/src/x.ts");
  expect(output.match(/eslint\(no-console\)/g)).toHaveLength(1);
});

test("a control character in a regular expression isn't reported", () => {
  expect(lint(["loose/escape.ts"])).toEqual({ status: 0, output: expect.not.stringContaining("no-control-regex") });
});

test("the Effect rules load as modules inside an office whose package.json says commonjs", () => {
  const copy = join(scratch, "commonjs/office/skill");

  write(join(scratch, "commonjs/package.json"), JSON.stringify({ type: "commonjs" }));
  cpSync(resolve(launcher, "../.."), copy, { recursive: true });

  const result = spawnSync("node", [join(copy, "scripts/typescript-lint.mjs"), "effect/tagged.ts", "--effect"], { cwd: fixtures, encoding: "utf8", env: { ...process.env, ...quiet, PATH: [tools, process.env.PATH].join(delimiter), TMPDIR: temp } });

  expect(result.status).toBe(1);
  expect(`${result.stdout}${result.stderr}`).toContain("effect(no-manual-tag-comparison)");
});

test("the target's own oxlint configuration is ignored", () => {
  const { status, output } = lint(["own"]);

  expect(status).toBe(1);

  expect(output).toContain("own/main.js");
  expect(output).toContain("own/nested/inner.js");

  for (const rule of ["eqeqeq", "no-console", "curly"]) {
    expect(output.split(`eslint(${rule})`)).toHaveLength(3);
  }
});

test("a file that isn't JavaScript or TypeScript is skipped, and nothing left succeeds", () => {
  expect(lint(["loose/page.html"])).toEqual({
    status: 0,
    output: "typescript-lint: skipped loose/page.html: not a JavaScript or TypeScript file, so there is nothing to check (scripts inside HTML aren't checked)\ntypescript-lint: nothing to check\n",
  });
});

test("a folder git ignores fails, naming it, while its files can still be named", () => {
  expect(lint(["repo/ignored"])).toEqual({ status: 2, output: "typescript-lint: repo/ignored is ignored by git, so oxlint would find no files in it; name its files instead\n" });
  expect(lint(["repo/ignored/generated.js"]).output).toContain("eslint(eqeqeq)");
});

test("bad operands fail before anything runs", () => {
  expect(lint(["loose/loose.ts", "missing.ts"])).toEqual({ status: 2, output: `typescript-lint: target does not exist: ${join(fixtures, "missing.ts")}\n` });
  expect(lint(["loose/loose.ts", "--fix"])).toEqual({ status: 2, output: "typescript-lint: unsupported argument: --fix\n" });
});

test("oxlint missing from PATH, or older than the minimum, fails naming it", () => {
  const path = process.env.PATH ?? "";

  expect(lint(["loose/loose.ts"], path)).toEqual({ status: 2, output: "typescript-lint: oxlint isn't on PATH; run office up in an office that selects the typescript-lint package\n" });

  const old = join(scratch, "old");

  write(join(old, "oxlint"), "#!/bin/sh\necho 'Version: 1.94.0'\n");
  chmodSync(join(old, "oxlint"), 0o755);

  expect(lint(["loose/loose.ts"], [old, tools, path].join(delimiter)).output).toEndWith(`typescript-lint: oxlint 1.94.0 at ${join(old, "oxlint")} is older than 1.95.0; run office up\n`);
});

test("runs leave the targets byte for byte as they were", () => {
  expect(snapshot(fixtures)).toEqual(before);
});
