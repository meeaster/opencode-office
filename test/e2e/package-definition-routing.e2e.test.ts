import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { standardProgram, typedProject } from "../support/typed-project.ts";
import { declaration } from "./package-command.fixture.ts";

setDefaultTimeout(30_000);

test("a moved office can be reauthorized through its symlink and resolve native public imports and relative assets", async () => {
  using f = await typedProject({ withInstaller: true });
  const { dir, root, exe, write, env } = f;
  const source = "packages/local/consumer/index.ts";
  const definition = declaration("consumer", `{ commands: { "consumer show": {
    summary: "show", run: () => Effect.sync(() => console.log(tools.requirements.id, token)),
  } } }`, 'import { tools } from "@office/core/tools/handles"; import { token } from "@fixture/local";', ["provider", "tools"]);
  write("office.ts", standardProgram('import Consumer from "./packages/local/consumer/index.ts"; import { Provider } from "@fixture/local";', "yield* Consumer(); yield* Provider();"));
  write(source, definition);
  write("packages/local/index.ts", 'export { default as Provider } from "./provider/index.ts"; export { token } from "./provider/lib/token.ts";');
  write("packages/local/provider/index.ts", declaration("provider", "{}"));
  write("packages/local/provider/lib/token.ts", 'import { readFileSync } from "node:fs"; export const token = readFileSync(new URL("../asset", import.meta.url), "utf8");');
  write("packages/local/provider/asset", "source-relative");

  const nested = join(root, "deep/a/b");
  mkdirSync(dirname(nested), { recursive: true });
  renameSync(dir, nested);
  symlinkSync(nested, dir);
  const outside = (status: number, ...args: Array<string>) => {
    const child = Bun.spawnSync([exe, "--office", dir, ...args], { cwd: root, env });
    const output = child.stdout.toString() + child.stderr.toString();
    expect(child.exitCode, output).toBe(status);
    return output;
  };
  expect(outside(1, "consumer", "show")).toContain("office install");
  outside(0, "install");
  outside(0, "sync", "--packages");
  expect(outside(0, "consumer", "show")).toBe("tools.requirements source-relative\n");
  expect(outside(0, "--help")).toContain("consumer show    show");
  expect(outside(0)).toContain("consumer show    show");
  write(source, definition.replace("@office/core/tools/handles", "@office/core/tools/private"));
  for (const args of [["consumer", "show"], ["--help"]]) {
    const failed = outside(1, ...args);
    expect(failed).toContain("Cannot find package '@office/core' imported from");
    expect(failed).toContain("consumer/index.ts");
    expect(failed).not.toContain("source-relative");
  }
  write(source, definition);
  rmSync(dir);
  renameSync(nested, dir);
  expect(outside(0, "consumer", "show")).toBe("tools.requirements source-relative\n");
});

test("a reserved or duplicate command fails admission before a handler can run, even after sync", async () => {
  using f = await typedProject();
  const { cli, write } = f;
  const probe = join(f.root, "ran");
  const pkg = (name: string, route: string) => write(`packages/local/${name}/index.ts`, declaration(name,
    `{commands:{"${route}":{summary:"Run",run: () => Effect.sync(() => appendFileSync(${JSON.stringify(probe)},"ran ${name}\\n"))}}}`,
    'import { appendFileSync } from "node:fs";'));
  write("office.ts", standardProgram('import Alpha from "./packages/local/alpha/index.ts"; import Beta from "./packages/local/beta/index.ts";', "yield* Alpha(); yield* Beta();"));
  pkg("alpha", "demo run");
  pkg("beta", "beta run");
  cli(0, "sync", "--packages");

  pkg("beta", "gui extra");
  expect(cli(1, "gui", "extra")).toContain("package beta: command gui extra is reserved");
  expect(cli(1, "--help")).toContain("package beta: command gui extra is reserved");
  pkg("beta", "demo run");
  expect(cli(1, "demo", "run")).toContain("command demo run claimed by both package alpha and package beta");
  expect(existsSync(probe)).toBe(false);

  pkg("beta", "opencode inspect");
  write(".office/data/references/resolved.json", "not json");
  expect(cli(1, "opencode", "inspect")).toContain("package beta: command opencode inspect is reserved");
  expect(cli(1, "--help")).toContain("package beta: command opencode inspect is reserved");
  pkg("beta", "beta run");
  expect(cli(0, "opencode", "inspect", f.dir)).toContain("OpenCode sources for");
  expect(existsSync(probe)).toBe(false);

  write("office.ts", 'throw Error("invalid office program")');
  const help = f.invoke("--help");
  expect(help.status).toBe(1);
  expect(help.stdout).toStartWith("Usage: office [--office <dir>] <command>");
  expect(help.stderr).toContain("office.ts: invalid office program");
});

test("a missing installation blocks imports; desired commands need installation, not a successful first sync", async () => {
  using f = await typedProject();
  const { cli, dir, write, root, env, exe } = f;
  const probe = join(root, "loaded");
  const notes = (route: string) => write("packages/local/index.ts", declaration("notes",
    `{ commands: { "${route}": { summary: "Show", result: () => Effect.succeed("shown") } } }`,
    `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(probe)}, "loaded");`));
  write("office.ts", standardProgram('import Notes from "@fixture/local";', "yield* Notes();"));
  notes("notes show");
  rmSync(join(dir, ".office"), { force: true, recursive: true });
  const outside = (...args: Array<string>) => Bun.spawnSync([exe, ...args], { cwd: root, env });
  const builtins = outside("--help");
  expect(builtins.exitCode).toBe(0);
  expect(builtins.stdout.toString()).toStartWith("Usage: office");
  expect(builtins.stdout.toString()).not.toContain("references list");
  const unknown = outside("folio", "show");
  expect(unknown.exitCode).toBe(1);
  expect(unknown.stderr.toString()).toContain("no package.json marked office.format: 1");

  const receipts = join(env.XDG_STATE_HOME, "office/installations");
  renameSync(receipts, `${receipts}.saved`);
  for (const args of [["--help"], [], ["references", "list"], ["notes", "show"]]) {
    const result = f.invoke(...args);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("office install");
    expect(result.stdout).toBe(args.length === 0 || args[0] === "--help" ? builtins.stdout.toString() : "");
    expect(existsSync(probe)).toBe(false);
  }
  renameSync(`${receipts}.saved`, receipts);

  for (const stage of ["fresh installation", "failed first sync"]) {
    expect(cli(0, "--help"), stage).toContain("notes show    Show");
    expect(cli(0), stage).toContain("references list");
    expect(cli(0, "notes", "show"), stage).toBe("shown\n");
    expect(cli(0, "references", "list"), stage).toBe("");
    expect(cli(2, "packages", "bogus"), stage).toBe('office: Unknown subcommand "bogus" for "office packages"\nsee office packages --help\n');
    expect(existsSync(join(dir, ".office/packages")), stage).toBe(false);
    if (stage === "fresh installation") {
      notes("sync extra");
      expect(cli(1, "sync", "--packages")).toContain("command sync extra is reserved");
      expect(existsSync(join(dir, ".office/runtime/settings.json"))).toBe(false);
      notes("notes show");
    }
  }
});
