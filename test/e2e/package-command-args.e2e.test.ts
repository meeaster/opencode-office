// Argument parsing and dispatch tables live in command-table.test.ts and direct-commands.test.ts.
// These cases cross the launcher and worker with a real installed package.
import { expect, test } from "bun:test";
import { standardProgram, typedProject } from "../support/typed-project.ts";
import { declaration } from "./package-command.fixture.ts";

const echoCommand = (name: string) => `run: ({args}) => Effect.sync(() => console.log(${JSON.stringify(name)}, JSON.stringify(args)))`;

test("the launcher forwards package arguments intact and consumes only its own flags", async () => {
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

  expect(outside("notes", "cat", "my notes/a b.md", "--office", dir, "--version", "--verbose", "--force"))
    .toBe('show ["my notes/a b.md","--version","--verbose","--force"]\n');
  expect(outside("--office", dir, "notes", "show", "--", "--office", "/elsewhere", "--help")).toBe('show ["--","--office","/elsewhere","--help"]\n');
  expect(cli(0, "notes", "--", "-h")).toBe('notes ["--","-h"]\n');
  expect(outside("--office", dir, "notes", "cat", "a b.md", "-h", "--verbose")).toBe("usage: office notes cat <path>\n\nShow a note\n");
  expect(cli(0, "notes", "--help")).toBe("usage: office notes\n\nNotes\n\nCommands:\n  notes show <path> | notes cat <path>\n                                  Show a note\n");
  expect(cli(1, "notes", "show", "--office", "--help")).toContain("office: option --office is ambiguous: --help starts with a dash");
  expect(cli(1, "check", "--force")).toContain("office: Unrecognized flag: --force in command office check");
}, 30_000);
