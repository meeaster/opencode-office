import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { appendFileSync, closeSync, existsSync, openSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { resolveTools } from "../../../src/schema.ts";
import { writeRuntimeLock } from "../../support/runtime-lock.ts";

function fixture() {
  const parent = mkdtempSync(join(tmpdir(), "office-project-cli-"));
  const dir = join(parent, "office");
  const checkout = resolve(import.meta.dir, "../../..");
  mkdirSync(join(dir, "node_modules/@office"), { recursive: true });
  symlinkSync(checkout, join(dir, "node_modules/@office/core"));
  symlinkSync(join(checkout, "node_modules/effect"), join(dir, "node_modules/effect"));
  mkdirSync(join(dir, "packages/note"), { recursive: true });
  writeFileSync(join(dir, "office.yaml"), "invalid: [");
  writeFileSync(join(dir, "office.ts"), `
    import { Office } from "@office/core";
    import { Standard } from "@office/core/standard";
    import { Effect, Console } from "effect";
    import { Note } from "./packages/note/office.ts";
    console.log("import noise");
    export default Office.define({ name: "studio" }, Effect.gen(function* () {
      yield* Console.log("selection noise");
      yield* Standard();
      yield* Note();
    }));
  `);
  const note = (value: string) => writeFileSync(join(dir, "packages/note/office.ts"), `
    import { Package } from "@office/core/sdk";
    import { Console, Effect } from "effect";
    export const Note = Package.declare(import.meta.url, { id: "note", description: "Notes" }, Package.define({
      setup: () => Console.log("setup noise"),
      commands: {
        note: { summary: "Base command", run: () => Console.log("base handler") },
        "note show": { summary: "Read a note", aliases: ["note read"], result: inputs => Effect.gen(function* () {
          yield* Console.log("result noise");
          return { exact: JSON.stringify([${JSON.stringify(value)}, ...inputs.args]) };
        }) },
      },
    }));
  `);
  note("first");
  function cli(...args: Array<string>) {
    const path = join(dir, "result");
    const fd = openSync(path, "w");
    const result = spawnSync(process.execPath, ["--no-install", join(import.meta.dir, "worker.fixture.ts"), dir, ...args], {
      env: { ...process.env, XDG_STATE_HOME: join(parent, "state") },
      cwd: "/", encoding: "utf8", stdio: ["ignore", "pipe", "pipe", "ignore", fd],
    });
    closeSync(fd);
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, data: readFileSync(path, "utf8") };
  }
  const pin = () => writeRuntimeLock({
    dir, name: "studio", state: join(parent, "state"), git: undefined, opencode: undefined,
    tools: resolveTools({ tools: { executor: { minimum_release_age: "7d" } } }), socketFirewall: true, packages: [], plugins: [],
  });
  return { dir, cli, note, pin, [Symbol.dispose]: () => rmSync(parent, { recursive: true, force: true }) };
}

for (const [mode, message] of [["direct", "installation verification attempted"], ["skew", "Invalid launcher installation protocol"], ["other", "does not match this project"]]) {
  test(`launcher installation: ${mode} fails before owner import`, () => {
    using f = fixture();
    const result = f.cli("fixture-launch-" + mode, "note");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
    expect(result.stderr).not.toContain("import noise");
  });
}

test("verified reads gather live commands without walking publication inputs", () => {
  using f = fixture();
  symlinkSync("missing", join(f.dir, "packages/note/unrelated"));
  expect(f.cli("fixture-launch-ok", "note", "show")).toMatchObject({ status: 0, data: '["first"]' });
});

test("verified check still rejects redirects in publication inputs", () => {
  using f = fixture();
  symlinkSync("missing", join(f.dir, "packages/note/unrelated"));
  expect(f.cli("fixture-launch-ok", "check").stderr).toContain("without redirects");
});

test("a command alias evaluates once and keeps its exact output isolated", () => {
  using f = fixture();
  const first = f.cli("note", "read", "--office", f.dir, "--", "--help", "--office", "there");
  expect(first).toMatchObject({ status: 0, stdout: "", data: '["first","--","--help","--office","there"]' });
  expect(first.stderr.trim().split("\n")).toEqual(["import noise", "selection noise", "setup noise", "result noise"]);
});

test("the worker uses a live edit to the package command", () => {
  using f = fixture();
  f.note("edited");
  expect(f.cli("note", "show")).toMatchObject({ status: 0, data: '["edited"]' });
});

test("a bare package command runs its base handler", () => {
  using f = fixture();
  expect(f.cli("note")).toMatchObject({ status: 0, stdout: "base handler\n" });
});

test("project help shows live commands without publishing", () => {
  using f = fixture();
  symlinkSync("missing", join(f.dir, "packages/note/unrelated"));
  const root = f.cli("fixture-launch-ok", "--help");
  expect(root.status).toBe(0);
  expect(root.stdout).toContain("note show | note read");
  expect(root.stdout).toContain("plan");
  expect(root.stdout).toContain("setup");
  expect(root.stdout).toContain("refresh");
  expect(root.stdout).toContain("executor credentials");
  expect(root.stdout).not.toContain("executor token");
  expect(existsSync(join(f.dir, ".office"))).toBe(false);
});

test("package help describes subcommands without invoking the base handler", () => {
  using f = fixture();
  const help = f.cli("note", "--help");
  expect(help.stdout).toContain("Read a note");
  expect(help.stdout).not.toContain("base handler");
  expect(existsSync(join(f.dir, ".office"))).toBe(false);
});

test("an unknown command exits 2 without publishing", () => {
  using f = fixture();
  expect(f.cli("missing").status).toBe(2);
  expect(existsSync(join(f.dir, ".office"))).toBe(false);
});

test("plan records only the observation", () => {
  using f = fixture();
  const plan = f.cli("plan");
  expect(plan.status).toBe(0);
  expect(plan.stdout).toContain("Standard.tools");
  expect(plan.stdout).toContain("Host supplied by this distribution");
  expect(plan.stdout).toContain("b".repeat(40));
  const observation = () => readFileSync(join(f.dir, ".office/runtime/desired.json"), "utf8");
  expect(observation()).toContain('"collection":"@test/note"');
  expect(observation()).toContain("package.office.");
  expect(observation()).not.toContain("script");
  expect(existsSync(join(f.dir, ".office/runtime/synced.json"))).toBe(false);
});

test("a failed plan replaces the previous observation without disclosing the error", () => {
  using f = fixture();
  const path = join(f.dir, ".office/runtime/desired.json");
  mkdirSync(join(f.dir, ".office/runtime"), { recursive: true });
  writeFileSync(path, '{"ok":true}');
  const observation = () => readFileSync(path, "utf8");
  writeFileSync(join(f.dir, "office.ts"), 'throw Error("private detail")');
  expect(f.cli("plan").status).toBe(1);
  expect(observation()).toContain('"ok":false');
  expect(observation()).not.toContain("private detail");
});

test("kernel handlers use the evaluated office", () => {
  using f = fixture();
  const pair = f.cli("--office", f.dir, "pair");
  expect(pair.status).toBe(1);
  expect(pair.stderr).toContain("no OpenCode server configured");
});

test("launcher-only operations are rejected before evaluation", () => {
  using f = fixture();
  const update = f.cli("packages", "update");
  expect(update.status).toBe(1);
  expect(update.stderr).toContain("not supported");
  expect(update.stderr).not.toContain("import noise");
});

test("check requires runtime pins before probing or publishing", () => {
  using f = fixture();
  expect(f.cli("check").stderr).toContain("run office pin");
  expect(existsSync(join(f.dir, ".office"))).toBe(false);
});

test("check gathers once and requires a completed application", async () => {
  using f = fixture();
  await f.pin();
  const missing = f.cli("check");
  expect(missing.status).toBe(1);
  expect(missing.stderr).toContain("No completed application");
  expect(missing.stderr.match(/setup noise/g)).toHaveLength(1);
});

test("check reports a package resolution failure before looking for an application", async () => {
  using f = fixture();
  await f.pin();
  const source = join(f.dir, "packages/note/office.ts");
  writeFileSync(source, readFileSync(source, "utf8").replace("setup: () =>", 'requireResolved: ({ phase }) => Effect.fail(new Error("missing pin for " + phase)), setup: () =>'));
  expect(f.cli("check").stderr).toContain("missing pin for check");
  expect(existsSync(join(f.dir, ".office/runtime/desired.json"))).toBe(false);
});

test("plan refuses to describe inputs changed by the owner import", () => {
  using f = fixture();
  appendFileSync(join(f.dir, "office.ts"), 'import { appendFileSync } from "node:fs"; appendFileSync(import.meta.path, " ");');
  const result = f.cli("fixture-launch-ok", "plan");
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("changed during evaluation");
  expect(readFileSync(join(f.dir, ".office/runtime/desired.json"), "utf8")).toContain('"ok":false');
});

test("inspect reads desired registrations", () => {
  using f = fixture();
  const result = f.cli("opencode", "inspect");
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("desired registration");
  expect(result.stdout).toContain("package note");
});

test("applied routes bypass the owner program", () => {
  using f = fixture();
  const applied = f.cli("--office", f.dir, "applied");
  expect(applied.stderr).toContain("Expected an applied command");
  expect(applied.stderr).not.toContain("import noise");
});

test("up reads applied state without evaluating the owner", () => {
  using f = fixture();
  const up = f.cli("up", "--office", f.dir, "--upgrade");
  expect(up.stderr).toContain("No completed application");
  expect(up.stderr).not.toContain("import noise");
});

test("typecheck reaches the project compiler without evaluating a broken office or requiring mise", () => {
  using f = fixture();
  writeFileSync(join(f.dir, "office.ts"), 'throw Error("must not evaluate")');
  writeFileSync(join(f.dir, "package.json"), JSON.stringify({ name: "studio", devDependencies: { typescript: "6.0.1" } }));
  mkdirSync(join(f.dir, "node_modules/typescript"));
  writeFileSync(join(f.dir, "node_modules/typescript/package.json"), JSON.stringify({ name: "typescript", version: "6.0.1" }));
  mkdirSync(join(f.dir, "node_modules/.bin"));
  writeFileSync(join(f.dir, "node_modules/.bin/tsc"), '#!/bin/sh\necho "$PWD $*"\n', { mode: 0o755 });
  const result = f.cli("--office", f.dir, "typecheck");
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout.trim()).toBe(f.dir + " --noEmit -p tsconfig.json");
});

test("installed parser describes credentials", () => {
  using f = fixture();
  const help = f.cli("executor", "credentials", "--help");
  expect(help.status, help.stderr).toBe(0);
  expect(help.stdout).toContain("--password-only");
});

test("the parser refuses unknown flags before invoking check", () => {
  using f = fixture();
  const invalid = f.cli("check", "--nope");
  expect(invalid.status).toBe(1);
  expect(invalid.stderr).toContain("Unrecognized flag: --nope in command office check");
});

test("inspect honors the explicit root and inspects nested config", () => {
  using f = fixture();
  const nested = join(f.dir, "repos/child");
  mkdirSync(nested, { recursive: true });
  writeFileSync(join(nested, "opencode.json"), "{}");
  const result = f.cli("opencode", "inspect", "repos/child", "--office", f.dir);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("native config: repos/<folder-2>/opencode.json");
});

test("inspect rejects paths escaping the explicit root", () => {
  using f = fixture();
  expect(f.cli("opencode", "inspect", "..", "--office", f.dir).stderr).toContain("inside the selected office");
});
