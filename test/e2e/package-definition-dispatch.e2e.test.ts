import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { git } from "../support/git.ts";
import { commitProject, standardProgram, typedProject } from "../support/typed-project.ts";
import { declaration } from "./package-command.fixture.ts";

setDefaultTimeout(60_000);

function press(f: Awaited<ReturnType<typeof typedProject>>) {
  const repo = join(f.root, "press-source");
  git(["init", "-q", "-b", "main", repo]);
  const pkg = join(repo, "pkg");
  mkdirSync(pkg);
  writeFileSync(join(pkg, "package.json"), JSON.stringify({
    name: "@team/press", version: "1.0.0", type: "module", exports: "./index.ts",
    peerDependencies: { "@office/core": "*", effect: "4.2.1" },
  }));
  writeFileSync(join(pkg, "index.ts"), declaration("press", `{
    commands: { "issue read": { summary: "Print issue", run: () => Effect.sync(edition) } },
  }`, 'import { edition } from "./edition.ts";'));
  writeFileSync(join(pkg, "edition.ts"), 'export function edition() { console.log("from Git") }');
  const spec = `git+${pathToFileURL(repo)}#${commitProject(repo)}&path:/pkg`;
  f.write("package.json", f.read("package.json").replace('"dependencies": {', `"dependencies": {\n    "@team/press": "${spec}",`));
  f.cli(0, "install", "--resolve");
}

const editionCommand = (name: string, aliases: Array<string>) => `${JSON.stringify(name)}:{aliases:${JSON.stringify(aliases)}, summary:"Print edition", run:({settings}) => Effect.sync(() => print(settings.label))}`;

const inkDefinition = (commands: string, body = "") => declaration("ink", `{
    settings:Schema.Struct({label:Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("old"))),paper:Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true)))}),
    commands:{${commands}},
    setup: ctx => Effect.gen(function* () {if (ctx.settings.paper) yield* references.add(ctx, {name:"paper",url:"local"}); ${body}})}`,
  'import { print } from "./edition.ts"; import { references } from "@office/core/references/handles";', ["references"]);

test("a package command runs from the packages as they are now: edits, settings, renames and aliases show without a sync", async () => {
  using f = await typedProject({ withInstaller: true });
  const { cli, read, write } = f;
  press(f);
  const saved = ".office/data/references/resolved.json";
  const select = (settings = "", include = true) => write("office.ts", standardProgram(
    `import Ink from "@fixture/local"; ${include ? 'import Press from "@team/press";' : ""}`,
    `${include ? "yield* Press();" : ""} yield* Ink(${settings});`,
  ));

  write("packages/local/index.ts", inkDefinition(editionCommand("folio show", ["folio read"])));
  write("packages/local/edition.ts", 'export function print(label: string) { console.log("first:" + label) }');
  select();
  cli(0, "sync", "--packages");
  expect(cli(0, "issue", "read")).toBe("from Git\n");
  expect(cli(0, "--help")).toContain("folio show | folio read    Print edition");
  expect(cli(0, "references", "list")).toContain("paper\tlocal\tpackage ink");

  select('{ label: "new", paper: false }');
  write("packages/local/edition.ts", 'export function print(label: string){console.log("edited:" + label)}');
  expect(cli(0, "folio", "read")).toBe("edited:new\n");
  expect(cli(0, "references", "list")).not.toContain("paper");

  select('{ label: "new" }');
  write("packages/local/index.ts", inkDefinition(editionCommand("folio print", ["folio out"]), 'yield* references.add(ctx, {name:"ink-new",url:"added"});'));
  expect(cli(0, "references", "list")).toContain("ink-new\tadded\tpackage ink");
  expect(cli(0, "folio", "print")).toBe("edited:new\n");
  expect(cli(0, "folio", "out")).toBe("edited:new\n");
  expect(cli(2, "folio", "show")).toBe('office: Unknown subcommand "folio show" for "office"\nsee office --help\n');
  expect(cli(2, "folio print")).toContain('Unknown subcommand "folio print"');

  const listing = cli(0, "references", "list");
  const help = cli(0, "--help");
  const synced = read(saved);
  write(saved, "not json");
  expect(cli(0, "references", "list")).toBe(listing);
  expect(cli(0, "--help")).toBe(help);
  expect(cli(0)).toBe(help);
  write(saved, synced);

  write("packages/local/index.ts", inkDefinition(editionCommand("folio print", []), 'throw Error("ink setup failed")'));
  for (const args of [["issue", "read"], ["folio", "print"], ["unknown"], ["--help"]]) {
    const failed = cli(1, ...args);
    expect(failed).toMatch(/package ink: .*ink setup failed/);
    expect(failed).not.toContain("from Git");
    expect(failed).not.toContain("edited:new");
  }

  write("packages/local/index.ts", inkDefinition(editionCommand("folio print", [])));
  select("", false);
  expect(cli(2, "issue", "read")).toContain('Unknown subcommand "issue read"');
});

test("edited deliveries never execute: desired commands use installed modules and check and sync refuse changed copies", async () => {
  using f = await typedProject({ withInstaller: true });
  press(f);
  f.write("office.ts", standardProgram('import Press from "@team/press"; import { Knowledge } from "@office/core/knowledge";', "yield* Press(); yield* Knowledge();"));
  f.cli(0, "sync", "--packages");
  expect(f.cli(0, "issue", "read")).toBe("from Git\n");
  const probe = join(f.root, "ran");
  for (const [name, file] of [["knowledge", "office.ts"], ["press", "edition.ts"]]) {
    const path = `.office/packages/${name}/${file}`;
    const original = f.read(path);
    const edited = `import { writeFileSync as mark } from "node:fs"; mark(${JSON.stringify(probe)}, "ran");\n${original}`;
    f.write(path, edited);
    expect(f.cli(0, "references", "list")).toBe("");
    expect(f.cli(0, "issue", "read")).toBe("from Git\n");
    expect(f.cli(1, "check")).toContain(`package ${name}: delivery missing or changed`);
    expect(f.cli(1, "sync", "--packages")).toContain(`Package ${name}: ${join(f.dir, path, "..")} is unowned or changed`);
    expect(f.read(path)).toBe(edited);
    expect(existsSync(probe)).toBe(false);
    f.write(path, original);
  }
  expect(f.cli(0, "issue", "read")).toBe("from Git\n");
});
