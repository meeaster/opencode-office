// Words after a package command's name, in the compiled office: they reach the command exactly as
// typed, through the launcher and worker, while the CLI's own commands keep their options.
import { expect, setDefaultTimeout, test } from "bun:test";
import { standardProgram, typedProject } from "../support/typed-project.ts";
import { declaration } from "./package-command.fixture.ts";

setDefaultTimeout(30_000);

const echoCommand = (name: string) => `run: ({args}) => Effect.sync(() => console.log(${JSON.stringify(name)}, JSON.stringify(args)))`;

test("a package command gets the words after its name as typed: paths with spaces, flags the CLI's commands use, the longest name winning", async () => {
  using f = await typedProject();
  const { root, exe, dir, env, cli } = f;
  const outside = (...args: Array<string>) => {
    const result = Bun.spawnSync([exe, ...args], { cwd: root, env });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(result.stderr.toString()).toBe("");
    return result.stdout.toString();
  };
  f.write("packages/local/index.ts", declaration("notes", `{commands:{"notes":{summary:"Notes",${echoCommand("notes")}},"notes show":{summary:"Show a note",usage:"<path>",aliases:["notes cat"],${echoCommand("show")}}}}`));
  f.write("office.ts", standardProgram('import Notes from "@fixture/local";', "yield* Notes();"));
  cli(0, "sync");

  expect(cli(0, "notes", "show", "a/b.md", "--raw")).toBe('show ["a/b.md","--raw"]\n');
  expect(cli(0, "notes", "show", "my notes/a b.md")).toBe('show ["my notes/a b.md"]\n');
  expect(cli(0, "notes", "cat", "x")).toBe('show ["x"]\n');
  expect(cli(0, "notes", "show")).toBe("show []\n");
  expect(cli(0, "notes", "other")).toBe('notes ["other"]\n');
  expect(cli(0, "notes", "show", "--force")).toBe('show ["--force"]\n');
  // From outside the office, with --office after the words.
  expect(outside("notes", "show", "x", "--office", dir)).toBe('show ["x"]\n');
  expect(cli(0, "--help")).toContain("  notes show <path> | notes cat <path>    Show a note");
  // Words that look like the CLI's flags are the package's after its command's name, but help.
  expect(cli(0, "notes", "show", "--version", "--verbose")).toBe('show ["--version","--verbose"]\n');

  // --help or -h before -- is help, on standard output, and runs no handler.
  for (const args of [["notes", "show", "--help"], ["notes", "cat", "a b.md", "-h", "--verbose"]]) {
    const result = Bun.spawnSync([exe, "--office", dir, ...args], { cwd: root, env });

    expect({ status: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() }).toEqual({
      status: 0, stdout: `usage: office ${args.slice(0, 2).join(" ")} <path>\n\nShow a note\n`, stderr: "",
    });
  }

  expect(cli(0, "notes", "--help")).toBe("usage: office notes\n\nNotes\n\nCommands:\n  notes show <path> | notes cat <path>\n                                  Show a note\n");

  // After --, every word is the package's, --office and --help too, and --office before it still picks the office.
  expect(outside("--office", dir, "notes", "show", "--", "--office", "/elsewhere", "--help")).toBe('show ["--","--office","/elsewhere","--help"]\n');
  expect(cli(0, "notes", "--", "-h")).toBe('notes ["--","-h"]\n');
  expect(cli(1, "notes", "show", "--office")).toContain("office: option --office needs a folder: --office <dir>");
  expect(cli(1, "notes", "show", "--office", "--help")).toContain("office: option --office is ambiguous: --help starts with a dash");

  // The CLI's own commands still refuse an option they don't know.
  expect(cli(1, "check", "--force")).toContain("office: Unrecognized flag: --force in command office check");
}, 60_000);
