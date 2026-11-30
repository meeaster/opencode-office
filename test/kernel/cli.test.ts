// The command line as declared with effect/cli, outside any office: generated help reaches every
// command, and a bad command line gets the parser's message on standard error with its status.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { office } from "../../src/commands/office.ts";
import { toolPath } from "../../src/tool.ts";

const outside = mkdtempSync(join(tmpdir(), "office-cli-"));

afterAll(() => rmSync(outside, { recursive: true, force: true }));

function cli(...args: string[]) {
  const result = Bun.spawnSync([process.execPath, "--no-install", toolPath("src/cli.ts"), ...args], { cwd: outside });

  return { status: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

type Declared = (typeof office.subcommands)[number]["commands"][number];

/** Each command that runs, by its words, and whether help lists it. */
function leaves(command: Declared, prefix: string[]): { words: string; listed: boolean }[] {
  const words = [...prefix, command.name];
  const subcommands = command.subcommands.flatMap(group => group.commands);

  return subcommands.length === 0 ? [{ words: words.join(" "), listed: !command.unlisted }] : subcommands.flatMap(sub => leaves(sub, words));
}

test("help lists every command office declares but the job's own, and a command's help gives its description and flags", () => {
  const help = cli("--help");
  const commands = office.subcommands.flatMap(group => group.commands).flatMap(command => leaves(command, []));

  expect(help).toMatchObject({ status: 0, stderr: "" });
  expect(help.stdout).toStartWith("usage: office <command>");

  for (const { words, listed } of commands) {
    if (listed) expect(help.stdout).toMatch(new RegExp(`^ {2}${words}( |$)`, "m"));
    else expect(help.stdout).not.toContain(words);
  }

  expect(cli()).toEqual(help);
  const sync = cli("sync", "--help");

  expect(sync).toMatchObject({ status: 0, stderr: "" });
  expect(sync.stdout).toStartWith("usage: office sync [--packages] [--references] [--release-machine] [--office <dir>] [--verbose]\n");
  expect(sync.stdout).toMatch(/^ {2}--release-machine +only remove every file the office wrote on this machine, and its consent$/m);
  expect(cli("--version").stdout).toMatch(/^office \S+ \(commit [0-9a-f]{12}/);
});

test("help shows --office as required where a command doesn't look for the office, and doesn't offer it to init, which still accepts it", () => {
  const settings = cli("settings", "get", "--help");

  expect(settings).toMatchObject({ status: 0, stderr: "" });
  expect(settings.stdout).toStartWith("usage: office settings get <package> --office <dir>\n");
  expect(settings.stdout).toMatch(/^ {2}--office <dir> +the office's folder$/m);
  expect(cli("init", "--help").stdout).not.toContain("--office");
  expect(cli("init", "--office", "x")).toEqual({ status: 1, stdout: "", stderr: "office: Missing required argument: dir\nsee office init --help\n" });
});

test("a bad command line gets the parser's words and where help is, on standard error: 2 for an unknown command, 1 otherwise", () => {
  for (const [args, message, status] of [
    [["packages", "bogus"], 'office: Unknown subcommand "bogus" for "office packages"\nsee office packages --help', 2],
    [["check", "--nope"], "office: Unrecognized flag: --nope in command office check\nsee office check --help", 1],
    [["init"], "office: Missing required argument: dir\nsee office init --help", 1],
    [["update", "--office", "x"], "office: Unrecognized flag: --office in command office update\nsee office update --help", 1],
    [["sync", "--packages", "--references"], "office: --packages, --references and --release-machine each choose what sync does: give one at most\nsee office sync --help", 1],
    [["update", "--minimum-release-age", "1d", "--version", "0.1.0"], "office: --version installs that exact release, whatever its age, so it takes no --minimum-release-age\nsee office update --help", 1],
  ] as const) {
    expect(cli(...args)).toEqual({ status, stdout: "", stderr: `${message}\n` });
  }
});
