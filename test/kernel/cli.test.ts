import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { office, runProjectCommand } from "../../src/commands/office.ts";
import { toolPath } from "../../src/tool.ts";
import { capturingLog, run } from "../support/effect.ts";
import { officeCommand } from "../support/cli.ts";

const outside = mkdtempSync(join(tmpdir(), "office-cli-"));

afterAll(() => rmSync(outside, { recursive: true, force: true }));

function cli(...args: Array<string>) {
  const result = Bun.spawnSync([...officeCommand(), ...args], { cwd: outside, env: { ...process.env, OFFICE_GITHUB_API_URL: "http://127.0.0.1:1" } });

  return { status: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

test("outside an office the launcher offers bootstrap help and its version", () => {
  const help = cli("--help");
  expect(help).toMatchObject({ status: 0, stderr: "" });
  expect(help.stdout).toContain("install [--resolve]");
  expect(help.stdout).toContain("settings get");
  expect(cli()).toEqual(help);
  expect(cli("--version").stdout).toMatch(/^office \S+ \(commit [0-9a-f]{12}.* · Bun \S+ · launcher protocols: /);
});

test("inspect discovers the project by folder from elsewhere, without authorizing an uninstalled project", () => {
  const dir = join(outside, "studio");
  mkdirSync(join(dir, "repos/child"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ office: { format: 1 } }));
  writeFileSync(join(dir, "office.ts"), 'throw Error("must not run")');
  const result = cli("opencode", "inspect", "studio/repos/child");
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("office install --office " + dir);
  expect(result.stderr).not.toContain("must not run");
  expect(cli("opencode", "inspect", "--office", "studio/repos/child").stderr).toContain("no package.json marked");
});

type Declared = (typeof office.subcommands)[number]["commands"][number];

/** Each command that runs, by its words, and whether help lists it. */
function leaves(command: Declared, prefix: Array<string>): Array<{ words: string; listed: boolean }> {
  const words = [...prefix, command.name];
  const subcommands = command.subcommands.flatMap(group => group.commands);

  return subcommands.length === 0 ? [{ words: words.join(" "), listed: !command.unlisted }] : subcommands.flatMap(sub => leaves(sub, words));
}

test("installed help lists every public command, with detailed flags on each command's own help", async () => {
  const lines: Array<string> = [];
  await run(capturingLog(runProjectCommand(["--help"], outside), lines));
  const help = lines.join("\n");
  expect(help).toStartWith("usage: office <command>");
  const commands = office.subcommands.flatMap(group => group.commands).flatMap(command => leaves(command, []));
  for (const { words, listed } of commands) {
    if (listed) {
      expect(help).toMatch(new RegExp(`^ {2}${words}( |$)`, "m"));
    } else {
      expect(help).not.toContain(words);
    }
  }
  const sync: Array<string> = [];
  await run(capturingLog(runProjectCommand(["sync", "--help"], outside), sync));
  expect(sync.join("\n")).toStartWith("usage: office sync [--packages] [--release-machine] [--office <dir>] [--verbose]\n");
  expect(sync.join("\n")).toMatch(/^ {2}--release-machine +only remove every file the office wrote on this machine, and its consent$/m);
  const credentials: Array<string> = [];
  await run(capturingLog(runProjectCommand(["executor", "credentials", "--help"], outside), credentials));
  expect(credentials.join("\n")).toContain("--password-only");
});

test("settings supports discovery and an explicit root; init takes its own directory", () => {
  const settings = cli("settings", "get", "--help");
  expect(settings).toMatchObject({ status: 0, stderr: "" });
  expect(settings.stdout).toContain("[--office <dir>]");
  expect(settings.stdout).toContain("settings get <package>");
  expect(cli("init", "--help").stdout).not.toContain("--office");
  expect(cli("init", "--office", "x")).toEqual({ status: 1, stdout: "", stderr: "office: Missing required argument: dir\nsee office init --help\n" });
});

test("bootstrap argument errors identify the command on stderr without loading a project", () => {
  for (const [args, message, status] of [
    [["packages", "bogus"], 'office: Unknown subcommand "bogus" for "office packages"\nsee office packages --help', 2],
    [["init"], "office: Missing required argument: dir\nsee office init --help", 1],
    [["update", "--office", "x", "--check"], "office: Unrecognized flag: --office in command office update\nsee office update --help", 1],
    [["sync", "--packages", "--release-machine"], "office: --packages and --release-machine each choose what sync does: give one at most\nsee office sync --help", 1],
    [["update", "--minimum-release-age", "1d", "--version", "0.1.0"], "office: --version installs that exact release, whatever its age, so it takes no --minimum-release-age\nsee office update --help", 1],
  ] as const) {
    expect(cli(...args)).toEqual({ status, stdout: "", stderr: `${message}\n` });
  }
});

test("installed parser errors have a help hint, exit 2 for unknown commands and 1 for invalid flags", () => {
  for (const [args, status, message] of [
    [["opencode", "bogus"], 2, 'office: Unknown subcommand "bogus" for "office opencode"\nsee office opencode --help'],
    [["check", "--nope"], 1, "office: Unrecognized flag: --nope in command office check\nsee office check --help"],
  ] as const) {
    const script = `
      import { run } from "./test/support/effect.ts";
      import { runProjectCommand } from "./src/commands/office.ts";
      await run(runProjectCommand(${JSON.stringify(args)}, ${JSON.stringify(outside)}));
    `;
    const result = Bun.spawnSync([process.execPath, "--no-install", "--no-env-file", "-e", script], { cwd: toolPath("") });
    expect(result.exitCode).toBe(status);
    expect(result.stdout.toString()).toBe("");
    expect(result.stderr.toString()).toBe(message + "\n");
  }
});
