// The live Mise layer against a recording stand-in for mise: each operation's command line, folder
// and environment, and how it reads what mise prints. Logic above mise is tested with the
// in-memory layer (test/support/mise.ts).
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Schema } from "effect";

import { MiseFailed, MiseUnreadable } from "../mise/data.ts";
import { Mise } from "../mise/mise.ts";
import type { Isolation, MiseOperations } from "../mise/mise.ts";
import { isolatedEnvironment } from "../mise/live.ts";
import { failureOf, run } from "../../../../test/support/effect.ts";
import { hostFolders } from "../../../../test/support/machine-folders.ts";

let dir: string;
let mise: string;

const saved = { FAKE_MISE: process.env.FAKE_MISE, MISE_ENV: process.env.MISE_ENV, __MISE_DIFF: process.env.__MISE_DIFF, MISE_GLOBAL_CONFIG_FILE: process.env.MISE_GLOBAL_CONFIG_FILE, PATH: process.env.PATH };

// Records each call (arguments, folder, every MISE_ variable and the few others the operations
// set), then answers from the file named after its first argument: `<name>.out`, `<name>.err`,
// `<name>.status`. With a `<name>.cwd-file`, it also records the named file in its folder.
const script = (folder: string) => `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^_*MISE_|^PATH$|^pnpm_|^npm_|^RUSTUP_AUTO_INSTALL$|^OFFICE_(BEHIND_SFW|TOOL_|STAGE_DIR)/.test(key)));
const at = (name) => path.join(${JSON.stringify(folder)}, name);
const read = (name) => fs.existsSync(at(name)) ? fs.readFileSync(at(name), "utf8") : undefined;
const name = args[0] === "--version" ? "version" : args[0];
const files = fs.existsSync(at(name + ".cwd-file")) ? { [read(name + ".cwd-file")]: fs.readFileSync(path.join(process.cwd(), read(name + ".cwd-file")), "utf8") } : {};
const conf = process.env.MISE_CONFIG_DIR === undefined ? "" : path.join(process.env.MISE_CONFIG_DIR, "conf.d");
const links = fs.existsSync(conf) ? fs.readdirSync(conf).sort().map((link) => fs.readlinkSync(path.join(conf, link))) : [];
fs.appendFileSync(at("calls"), JSON.stringify({ args, cwd: process.cwd(), env, files, links }) + "\\n");
process.stdout.write(read(name + ".out") ?? "");
process.stderr.write(read(name + ".err") ?? "");
process.exit(Number(read(name + ".status") ?? 0));
`;

const Call = Schema.fromJsonString(Schema.Struct({ args: Schema.Array(Schema.String), cwd: Schema.String, env: Schema.Record(Schema.String, Schema.String), files: Schema.Record(Schema.String, Schema.String), links: Schema.Array(Schema.String) }));

type Call = typeof Call.Type;

function calls(): Array<Call> {
  const path = join(dir, "fake/calls");

  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map(line => Schema.decodeUnknownSync(Call)(line)) : [];
}

/** What the stand-in answers to `name`: its output, standard error and status. */
function answer(name: string, out: string, { err = "", status = 0 } = {}): void {
  writeFileSync(join(dir, `fake/${name}.out`), out);
  writeFileSync(join(dir, `fake/${name}.err`), err);
  writeFileSync(join(dir, `fake/${name}.status`), String(status));
}

const live = <A, E>(use: (operations: MiseOperations) => Effect.Effect<A, E>) => Mise.use(use);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "office-mise-live-"));
  mkdirSync(join(dir, "fake"));
  mise = join(dir, "fake/mise");
  writeFileSync(mise, script(join(dir, "fake")), { mode: 0o755 });
  process.env.FAKE_MISE = join(dir, "fake");
});

afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }

  rmSync(dir, { recursive: true, force: true });
});

test("version and registry are read without config; the registry once per executable, short names before aliases", async () => {
  answer("version", "2026.11.7 linux-x64 (2026-11-20)\n");
  answer("registry", JSON.stringify([{ short: "node", backends: ["core:node"], aliases: ["nodejs"] }, { short: "nodejs", backends: ["aqua:other/nodejs"] }, { short: "none", backends: [] }]));

  const [version, first, second] = await run(Effect.all([live(m => m.version(mise)), live(m => m.registry(mise)), live(m => m.registry(mise))]));

  expect(version).toBe("2026.11.7");
  expect([...first]).toEqual([["node", "core:node"], ["nodejs", "aqua:other/nodejs"]]);
  expect(second).toBe(first);
  expect(calls().map(call => [call.args, call.cwd, call.env.MISE_NO_CONFIG])).toEqual([[["--version"], expect.any(String), "1"], [["registry", "--json"], "/", "1"]]);

  answer("version", "not a version\n");
  expect(await run(live(m => m.version(mise)))).toBeUndefined();
  answer("registry", "", { err: "mise ERROR offline\n", status: 1 });
  expect((await failureOf(live(m => m.registry(mise)))).message).toBe(`${mise} registry --json failed: mise ERROR offline`);
  answer("registry", "[{}]");
  expect((await failureOf(live(m => m.registry(mise)))).message).toStartWith("mise registry --json: ");
});

test("within one command each file's version and registry are asked once; a mise replaced in place is asked again", async () => {
  answer("version", "2026.11.7\n");
  answer("registry", "[]");
  const replaced = join(dir, "fake/mise.new");

  const versions = await run(Effect.gen(function* () {
    const first = yield* live(m => m.version(mise));
    const again = yield* live(m => m.version(mise));

    yield* live(m => m.registry(mise));
    // As setup's install does: a new file renamed over the old one, which answers another version.
    answer("version", "2026.11.14\n");
    writeFileSync(replaced, script(join(dir, "fake")), { mode: 0o755 });
    renameSync(replaced, mise);

    return [first, again, yield* live(m => m.version(mise)), yield* live(m => m.registry(mise)).pipe(Effect.as("read"))];
  }));

  expect(versions).toEqual(["2026.11.7", "2026.11.7", "2026.11.14", "read"]);
  expect(calls().map(call => call.args[0])).toEqual(["--version", "registry", "--version", "registry"]);
});

test("concurrent askers share one lookup; what is installed is read once per tool until this layer installs", async () => {
  answer("version", "2026.11.7\n");
  answer("ls", JSON.stringify([{ version: "1.2.0" }]));

  await run(Effect.gen(function* () {
    yield* Effect.all([live(m => m.version(mise)), live(m => m.version(mise)), live(m => m.installed(mise, "age")), live(m => m.installed(mise, "age"))], { concurrency: "unbounded" });
    yield* live(m => m.installed(mise, "gh"));
    yield* live(m => m.installHost({ argv: [mise] }, ["age@1.3.2"]));
    yield* live(m => m.installed(mise, "age"));
  }));

  const asked = calls().map(call => call.args.slice(0, 4).join(" "));

  // The first two ran at once, in either order.
  expect(asked.slice(0, 2).toSorted()).toEqual(["--version", "ls --installed --json age"]);
  expect(asked.slice(2)).toEqual(["ls --installed --json gh", "install age@1.3.2", "ls --installed --json age"]);
});

test("resolve asks which in the office's folder under the caller's config, installing nothing; only an absolute path counts", async () => {
  answer("which", "/opt/node/bin/node\n");
  process.env.MISE_ENV = "work";

  expect(await run(live(m => m.resolve(mise, dir, "node")))).toBe("/opt/node/bin/node");
  expect(calls()[0]).toMatchObject({ args: ["which", "node"], cwd: dir, env: { MISE_AUTO_INSTALL: "0", MISE_ENV: "work" } });

  answer("which", "node\n");
  expect(await run(live(m => m.resolve(mise, dir, "node")))).toBeUndefined();
});

test("sysroot asks the rustc mise runs in the office's folder under the caller's config, installing nothing through mise or rustup; only an absolute path counts", async () => {
  answer("exec", "/rustup/toolchains/1.100.1-x86_64-unknown-linux-gnu\n");
  process.env.MISE_ENV = "work";

  expect(await run(live(m => m.sysroot(mise, dir)))).toBe("/rustup/toolchains/1.100.1-x86_64-unknown-linux-gnu");
  expect(calls()[0]).toMatchObject({ args: ["exec", "--", "rustc", "--print", "sysroot"], cwd: dir, env: { MISE_AUTO_INSTALL: "0", RUSTUP_AUTO_INSTALL: "0", MISE_ENV: "work" } });

  answer("exec", "", { err: "mise ERROR rustc: command not found", status: 127 });
  expect(await run(live(m => m.sysroot(mise, dir)))).toBeUndefined();
});

test("the host's installs are read and made from / without config, never asking or updating mise; an install goes through the program given", async () => {
  answer("ls", JSON.stringify([{ version: "1.2.0", installed: true }, { version: "1.3.0", installed: false }, { version: "1.4.0" }]));
  answer("which", "/installs/age/1.2.0/age-keygen\n");

  expect(await run(live(m => m.installed(mise, "age")))).toEqual(["1.2.0", "1.4.0"]);
  expect(await run(live(m => m.installedExecutable(mise, "age", "1.2.0", "age-keygen")))).toBe("/installs/age/1.2.0/age-keygen");
  await run(live(m => m.installHost({ argv: [mise], env: { OFFICE_BEHIND_SFW: "1" } }, ["sops@3.13.3", "age@1.2.1"])));

  expect(calls().map(call => [call.args, call.cwd, call.env.MISE_NO_CONFIG, call.env.MISE_YES, call.env.MISE_NO_AUTO_UPDATE])).toEqual([
    [["ls", "--installed", "--json", "age"], "/", "1", "1", "1"],
    [["which", "age-keygen", "--tool=age@1.2.0"], "/", "1", "1", "1"],
    [["install", "sops@3.13.3", "age@1.2.1"], "/", "1", "1", "1"],
  ]);
  expect(calls()[2].env.OFFICE_BEHIND_SFW).toBe("1");

  answer("ls", "not json");
  answer("which", "", { status: 1 });
  answer("install", "downloading\n", { err: "mise ERROR network\n", status: 1 });
  expect(await run(live(m => m.installed(mise, "age")))).toBeUndefined();
  expect(await run(live(m => m.installedExecutable(mise, "age", "1.2.0", "age")))).toBeUndefined();
  expect(await failureOf(live(m => m.installHost({ argv: [mise] }, ["sops@3.13.3"])))).toEqual(new MiseFailed({ status: 1, stdout: "downloading\n", stderr: "mise ERROR network\n" }));
});

test("a folder's pins: outdated at the office's age, latest, install, lock, trust and install of its config, each in that folder, never asking", async () => {
  answer("outdated", '{"jq":{"requested":"1.7.1","current":"1.7.1","latest":"1.8.0"}}\n', { err: "mise WARN could not check gh for updates\n" });
  answer("latest", "1.8.0\n");

  expect(await run(live(m => m.outdated(mise, dir, ["jq@1.7.1", "gh@2.75.0"], "5d")))).toEqual({ rows: { jq: { requested: "1.7.1", current: "1.7.1", latest: "1.8.0" } }, unchecked: ["mise WARN could not check gh for updates"] });
  expect(await run(live(m => m.latest(mise, dir, "jq", "5d")))).toBe("1.8.0");
  await run(live(m => m.latest(mise, dir, "jq@1.7.1")));
  await run(live(m => m.install({ argv: ["/bin/sh", "-c", 'exec "$0" "$@"', mise], env: { OFFICE_BEHIND_SFW: "1" } }, dir, ["jq@1.8.0"])));
  await run(live(m => m.lock(mise, dir)));
  await run(live(m => m.trust(mise, join(dir, "mise.toml"))));
  await run(live(m => m.installConfig({ argv: [mise] }, dir)));

  expect(calls().map(call => [call.args, call.cwd === dir])).toEqual([
    [["outdated", "--bump", "--json", "--", "jq@1.7.1", "gh@2.75.0"], true],
    [["latest", "jq", "--minimum-release-age", "5d"], true],
    [["latest", "jq@1.7.1"], true],
    [["install", "jq@1.8.0"], true],
    [["lock"], true],
    [["trust", "--quiet", join(dir, "mise.toml")], false],
    [["install", "--quiet"], true],
  ]);
  expect(calls()[0].env).toMatchObject({ MISE_MINIMUM_RELEASE_AGE: "5d", MISE_YES: "1" });
  expect(calls().slice(1, 5).every(call => call.env.MISE_YES === "1" && call.env.MISE_MINIMUM_RELEASE_AGE === process.env.MISE_MINIMUM_RELEASE_AGE)).toBe(true);
  expect(calls()[3].env.OFFICE_BEHIND_SFW).toBe("1");

  answer("outdated", "not json");
  const notJson = await failureOf(live(m => m.outdated(mise, dir, ["jq@1.7.1"], "5d")));

  expect(notJson).toBeInstanceOf(MiseUnreadable);
  expect(notJson).toMatchObject({ json: false });
  answer("outdated", '{"jq":{"requested":"1.7.1"}}');
  const unread = await failureOf(live(m => m.outdated(mise, dir, ["jq@1.7.1"], "5d")));

  expect(unread).toBeInstanceOf(MiseUnreadable);
  expect(unread).toMatchObject({ json: true });
  answer("lock", "", { err: "mise ERROR Version: 2026.11.7\nmise ERROR lock failed\n", status: 1 });
  expect(await failureOf(live(m => m.lock(mise, dir)))).toEqual(new MiseFailed({ status: 1, stdout: "", stderr: "mise ERROR Version: 2026.11.7\nmise ERROR lock failed\n" }));
});

/** An isolated run's folders under the test's folder. */
function isolation(extra: Partial<Isolation> = {}): Isolation {
  const root = join(dir, "root");

  mkdirSync(join(root, "plan"), { recursive: true });
  mkdirSync(join(root, "releases"), { recursive: true });

  return { root, dir: join(root, "plan"), trusted: join(root, "plan"), runtimes: ["/runtimes"], ...extra };
}

test("an isolated run reads only its own folders, with none of the caller's mise variables (an activated shell's among them) and no shims on PATH", async () => {
  process.env.MISE_GLOBAL_CONFIG_FILE = join(dir, "ambient.toml");
  process.env.__MISE_DIFF = "diff";
  process.env.PATH = `${hostFolders().miseShims}:/usr/bin:/bin`;
  answer("ls-remote", "2.1.0\n2.1.1\n", { err: "mise WARN  openspec: no release dates\n" });
  const folders = isolation({ dir: join(dir, "root/releases") });

  expect(await run(live(m => m.listsRelease({ argv: [mise] }, folders, "npm:openspec", "2.1.0")))).toEqual({ listed: true, warnings: ["mise WARN  openspec: no release dates"] });
  expect(await run(live(m => m.listsRelease({ argv: [mise] }, folders, "npm:openspec", "2.1")))).toMatchObject({ listed: false });

  const [{ args, cwd, env }] = calls();
  const root = join(dir, "root");

  expect(args).toEqual(["ls-remote", "npm:openspec", "2.1.0"]);
  expect(cwd).toBe(join(root, "releases"));
  expect(env).toEqual({
    PATH: "/runtimes:/usr/bin:/bin",
    MISE_CONFIG_DIR: join(root, "config"),
    MISE_GLOBAL_CONFIG_FILE: join(root, "config/config.toml"),
    MISE_SYSTEM_CONFIG_DIR: join(root, "system"),
    MISE_DATA_DIR: join(root, "data"),
    MISE_STATE_DIR: join(root, "state"),
    MISE_CACHE_DIR: join(root, "cache"),
    MISE_CEILING_PATHS: root,
    MISE_TRUSTED_CONFIG_PATHS: join(root, "plan"),
    MISE_AUTO_INSTALL: "0",
    MISE_MINIMUM_RELEASE_AGE: "0d",
  });
});

test("an isolated mise run gets none of the caller's mise variables, an activated shell's among them", () => {
  const env = isolatedEnvironment(
    { PATH: "/shims:/usr/bin", HOME: "/home/someone", MISE_ENV: "work", __MISE_DIFF: "diff", __MISE_SESSION: "session", __MISE_ORIG_PATH: "/shims:/usr/bin" },
    "/shims", { root: "/root", dir: "/root/plan", trusted: "/root/plan", runtimes: ["/runtimes"] },
  );

  expect(Object.keys(env).filter(key => key.startsWith("__MISE_"))).toEqual([]);
  expect(env.MISE_ENV).toBeUndefined();
  expect(env.HOME).toBe("/home/someone");
  expect(env.PATH).toBe("/runtimes:/usr/bin");
});

test("a plan writes the planning mise.toml, one age for all and a tool's own where given, and reads mise's dry run with its warnings", async () => {
  writeFileSync(join(dir, "fake/upgrade.cwd-file"), "mise.toml");
  answer("upgrade", "Would install bun@1.4.5\nWould install npm:openspec@2.1.1\nsomething else\n", { err: "mise WARN  aws-cli: no release dates\nmise INFO other\n" });

  expect(await run(live(m => m.plan({ argv: [mise] }, isolation(), "3d", [{ name: "core:bun", age: "7d" }, { name: "npm:openspec" }, { name: "npm:tsrs", prerelease: true }, { name: "npm:tsx", prerelease: true, age: "0d" }])))).toEqual({ installs: new Map([["bun", "1.4.5"], ["npm:openspec", "2.1.1"]]), warnings: ["mise WARN  aws-cli: no release dates"] });
  expect(calls()[0]).toMatchObject({
    args: ["upgrade", "--bump", "--dry-run"],
    cwd: join(dir, "root/plan"),
    files: {
      "mise.toml": [
        '[settings]', 'minimum_release_age = "3d"', "", "[tools]",
        '"core:bun" = { version = "latest", minimum_release_age = "7d" }',
        '"npm:openspec" = "latest"',
        '"npm:tsrs" = { version = "latest", prerelease = true }',
        '"npm:tsx" = { version = "latest", prerelease = true, minimum_release_age = "0d" }',
        "",
      ].join("\n"),
    },
  });

  answer("upgrade", "Would install bun@1.4.5\nWould install bun@1.4.6\n");
  expect(await failureOf(live(m => m.plan({ argv: [mise] }, isolation(), "3d", [{ name: "core:bun" }])))).toEqual(new MiseUnreadable({ json: true, issues: ["mise planned bun twice"], stderr: "" }));
  answer("upgrade", "", { err: "mise ERROR no network\n", status: 2 });
  expect(await failureOf(live(m => m.plan({ argv: [mise] }, isolation(), "3d", [{ name: "core:bun" }])))).toEqual(new MiseFailed({ status: 2, stdout: "", stderr: "mise ERROR no network\n" }));
});

test("staging installs exactly one release into its own data folder, never asking, and finds its install, executables and a package's task", async () => {
  const data = join(dir, "data-1");
  const stage = isolation({ dir: join(dir, "root/plan"), data, variables: { MISE_NPM_PACKAGE_MANAGER: "pnpm", pnpm_config_minimum_release_age: "4320" } });

  writeFileSync(join(dir, "fake/install.cwd-file"), "mise.toml");
  answer("where", `${data}/installs/bun/1.4.4\n`);
  answer("which", `${data}/installs/bun/1.4.4/bin/bun\n`);
  answer("tasks", JSON.stringify({ name: "stage", source: "/office/packages/p/mise.toml" }));

  await run(live(m => m.installExact({ argv: [mise] }, stage, "core:bun", "1.4.4")));
  expect(await run(live(m => m.where({ argv: [mise] }, stage, "core:bun@1.4.4")))).toBe(`${data}/installs/bun/1.4.4`);
  expect(await run(live(m => m.toolExecutable({ argv: [mise] }, stage, "core:bun@1.4.4", "bun")))).toBe(`${data}/installs/bun/1.4.4/bin/bun`);

  const task = isolation({ ceiling: dir, path: ["/office/state/tools/current/bin"], variables: { OFFICE_STAGE_DIR: "/stage", OFFICE_TOOL_NAME: "t", OFFICE_TOOL_VERSION: "1" } });

  expect(await run(live(m => m.taskSource({ argv: [mise] }, task, "stage")))).toBe("/office/packages/p/mise.toml");
  await run(live(m => m.runTask({ argv: [mise] }, task, "stage")));

  const [install, where, which, info, ran] = calls();

  expect(install).toMatchObject({ args: ["install"], files: { "mise.toml": '[tools]\n"core:bun" = "1.4.4"\n' }, env: { MISE_DATA_DIR: data, MISE_YES: "1", MISE_NPM_PACKAGE_MANAGER: "pnpm", pnpm_config_minimum_release_age: "4320" } });
  expect([where.args, which.args, info.args, ran.args]).toEqual([["where", "core:bun@1.4.4"], ["which", "bun", "--tool", "core:bun@1.4.4"], ["tasks", "info", "stage", "--json"], ["run", "stage"]]);
  expect([where.env.MISE_DATA_DIR, which.env.MISE_YES]).toEqual([data, "1"]);
  expect(ran.env).toMatchObject({ MISE_CEILING_PATHS: dir, OFFICE_STAGE_DIR: "/stage", OFFICE_TOOL_NAME: "t", OFFICE_TOOL_VERSION: "1", MISE_DATA_DIR: join(dir, "root/data") });
  expect(ran.env.MISE_YES).toBeUndefined();
  expect(ran.env.PATH.split(":").slice(0, 2)).toEqual(["/office/state/tools/current/bin", "/runtimes"]);

  answer("tasks", "{}");
  expect(await run(live(m => m.taskSource({ argv: [mise] }, task, "stage")))).toBeUndefined();
  const err = "mise ERROR Failed to install core:bun@1.4.4: gone\nmise ERROR Run with --verbose or MISE_VERBOSE=1 for more information\n";

  answer("install", "", { err, status: 1 });
  expect(await failureOf(live(m => m.installExact({ argv: [mise] }, stage, "core:bun", "1.4.4")))).toEqual(new MiseFailed({ status: 1, stdout: "", stderr: err }));
});

test("bootstrap reads only the files given, linked in order into a scratch conf.d, with none of the variables that point mise at other config", async () => {
  const files = [join(dir, "a.toml"), join(dir, "machine.mise.toml")];

  for (const file of files) {
    writeFileSync(file, "");
  }
  process.env.MISE_GLOBAL_CONFIG_FILE = join(dir, "ambient.toml");
  answer("bootstrap", JSON.stringify({ resources: [{ id: { kind: "package", name: "apt:nasm" }, action: "create", current: "missing" }, { id: { kind: "hook", name: "pre" }, action: "run" }], summary: {} }));

  expect(await run(live(m => m.bootstrapPlan(mise, files)))).toEqual({ resources: [{ kind: "package", name: "apt:nasm", action: "create", current: "missing" }, { kind: "hook", name: "pre", action: "run", current: undefined }], unchanged: 0 });
  const [call] = calls();

  expect(call).toMatchObject({ args: ["bootstrap", "plan", "--json"], cwd: "/", links: files });
  expect(call.env.MISE_GLOBAL_CONFIG_FILE).toBeUndefined();
  expect(call.env.MISE_SYSTEM_CONFIG_DIR).toBe(join(call.env.MISE_CONFIG_DIR, "system"));
  // The scratch config goes when the run ends.
  expect(existsSync(call.env.MISE_CONFIG_DIR)).toBe(false);

  answer("bootstrap", "not json");
  const unread = await failureOf(live(m => m.bootstrapPlan(mise, files)));

  expect(unread).toBeInstanceOf(MiseUnreadable);
  expect(unread).toMatchObject({ json: true });
  answer("bootstrap", "", { err: "mise ERROR sudo\n", status: 1 });
  expect(await failureOf(live(m => m.bootstrap(mise, files)))).toEqual(new MiseFailed({ status: 1, stdout: "", stderr: "" }));
  expect(calls().at(-1)).toMatchObject({ args: ["bootstrap", "--only", "packages,files", "--yes"], cwd: "/", links: files });
});
