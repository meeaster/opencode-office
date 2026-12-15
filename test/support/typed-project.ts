import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { ConfigProvider, Effect } from "effect";

import { graphOf, parseLock } from "../../src/project/graph.ts";
import { projectPolicy } from "../../src/project/policy.ts";
import { recordInstallation } from "../../src/project/receipt.ts";
import { toolPath, toolRepository } from "../../src/tool.ts";
import { fixtureExecutable } from "./compiled.fixture.ts";
import { run } from "./effect.ts";
import { git } from "./git.ts";
import { sharedToolsLock } from "./test-package.ts";
import { projectRegistry } from "./typed-registry.ts";

const base = tmpdir();
if (process.env.OFFICE_TEST_ROOT !== base || homedir() !== join(base, "home")) {
  throw new Error("Use ./bin/test for typed project fixtures");
}
const seed = join(base, "typed-seed");
const tools = join(base, "typed-tools");
const testPath = [join(base, "bin"), join(base, "zz-registry"), "/usr/bin", "/bin"].join(":");
const exe = join(seed, "office");
const ready = join(seed, "registry");
const checkout = toolPath(".");
const read = (path: string) => readFileSync(path, "utf8");
const bunEnv: Record<string, string> = {};
for (const name of ["BUN_JSC_useBaselineJIT", "BUN_JSC_numberOfGCMarkers", "BUN_RUNTIME_TRANSPILER_CACHE_PATH"]) {
  const value = process.env[name];
  if (value !== undefined) {
    bunEnv[name] = value;
  }
}

function write(path: string, text: string, mode = 0o644) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, { mode });
}

export function commitProject(repo: string) {
  git(["add", "-f", "."], repo);
  git(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture"], repo);
  return git(["rev-parse", "HEAD"], repo);
}

function collection() {
  const repo = join(seed, "core");
  git(["init", "-q", "-b", "main", repo]);
  const files = git(["ls-files", "-co", "--exclude-standard", "-z", "--",
    "LICENSE", "README.md", "package.json", "src", "sdk", "packages"], checkout);
  for (const file of files.split("\0")) {
    if (file && existsSync(join(checkout, file))) {
      mkdirSync(dirname(join(repo, file)), { recursive: true });
      copyFileSync(join(checkout, file), join(repo, file));
    }
  }
  return `git+${pathToFileURL(repo)}#${commitProject(repo)}`;
}

function machine(root: string) {
  const home = join(root, "home");
  const bin = join(root, "bin");
  const machineDir = join(root, "machine");
  const runtime = join(root, "runtime");
  const temp = join(root, "tmp");
  for (const dir of [home, bin, runtime, temp]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return {
    ...bunEnv,
    HOME: home, TMPDIR: temp, XDG_RUNTIME_DIR: runtime, XDG_STATE_HOME: join(root, "state"),
    XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "data"), XDG_CACHE_HOME: join(root, "cache"),
    OFFICE_MACHINE_DIR: machineDir, OFFICE_MACHINE_RECORD: join(machineDir, "machine.json"),
    OFFICE_MISE_CONFIG_DIR: join(root, "mise"), OFFICE_SYSTEMD_USER_DIR: join(root, "units"),
    OFFICE_APP_CONFIG_DIR: join(root, "app-config"), OFFICE_APP_PANELS_DIR: join(root, "panels"),
    PATH: `${bin}:${testPath}`, GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "file",
    OFFICE_SYSTEM_PLATFORM: "", SHELL: "/bin/sh", NO_COLOR: "1",
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${root}/absent`, DOCKER_HOST: `unix://${root}/absent`,
    OFFICE_GITHUB_API_URL: "http://127.0.0.1:1",
  };
}

type Machine = ReturnType<typeof machine>;
export function installer(root: string, env: Machine, registry: string, offline: boolean) {
  const url = new URL(registry);
  if (url.hostname !== "127.0.0.1" || url.protocol !== "http:") {
    throw new Error("Expected a loopback registry");
  }
  const bin = join(root, "bin");
  // The launcher's mise: it "installs" nothing and answers with the fixture's pnpm, whose shim points
  // pnpm at the loopback registry.
  write(join(bin, "mise"), `#!/bin/sh
case "$1 $3" in
  "install "*) exit 0 ;;
  "which --tool=pnpm@"*) echo "$(dirname "$0")/pnpm" ;;
  *) exec '${join(base, "zz-registry/mise")}' "$@" ;;
esac
`, 0o755);
  // The office's Socket Firewall, where the launcher installs it.
  write(join(env.XDG_DATA_HOME, "office/host-tools/bin/sfw"), `#!/bin/sh
exec '${join(tools, "sfw")}' "$@"
`, 0o755);
  write(join(bin, "pnpm"), `#!/bin/sh
set -eu
export GIT_ALLOW_PROTOCOL=file GIT_CONFIG_NOSYSTEM=1 NO_UPDATE_NOTIFIER=1
export pnpm_config_update_notifier=false pnpm_config_fetch_retries=0 pnpm_config_offline=${offline}
export pnpm_config_registry=${url.origin}/ npm_config_registry=${url.origin}/
exec '${join(tools, "pnpm")}' "$@"
`, 0o755);
  env.PATH = `${bin}:${tools}:${testPath}`;
}

export const standardProgram = (imports = "", calls = "", options = "") => `
import { Effect } from "effect";
import { Office } from "@office/core";
import { Standard } from "@office/core/standard";
${imports}
export default Office.define({ name: "studio" }, Effect.gen(function* () {
  yield* Standard(${options});
  ${calls}
}));
`;

export const noFirewallTools = { sfw: { track: "release", enabled: false } } as const;

async function prepare() {
  if (existsSync(ready)) {
    return;
  }
  for (const name of ["pnpm", "sfw"]) {
    if (!existsSync(join(tools, name))) {
      throw new Error(`Typed project tests need external ${name}: bin/test takes pnpm from PATH and Socket Firewall from office's host-tools (office install puts it there) or $SFW`);
    }
  }
  mkdirSync(seed);
  const env = machine(seed);
  const dir = join(seed, "studio");
  await fixtureExecutable(exe);
  execFileSync(exe, ["init", dir], { cwd: seed, env });
  const repo = collection();
  write(join(dir, "package.json"), JSON.stringify({
    name: "studio", private: true, type: "module", office: { format: 1 },
    dependencies: { "@office/core": repo, effect: "4.2.1", "@effect/platform-bun": "4.2.1", "@fixture/local": "workspace:*" },
  }, null, 2));
  write(join(dir, "pnpm-workspace.yaml"), `packages: ["packages/*"]
autoInstallPeers: false
strictPeerDependencies: true
blockExoticSubdeps: true
minimumReleaseAge: 4320
saveExact: true
`);
  write(join(dir, "packages/local/package.json"), JSON.stringify({
    name: "@fixture/local", private: true, type: "module", exports: "./index.ts",
    peerDependencies: { "@office/core": "*", effect: "4.2.1" },
  }));
  write(join(dir, "packages/local/index.ts"), "export {};\n");
  write(join(dir, "office.ts"), standardProgram());
  write(join(dir, "office.lock"), sharedToolsLock("  core:bun: { version: 1.4.4 }"));
  const server = projectRegistry(seed);
  try {
    installer(seed, env, server.url.origin, false);
    const child = Bun.spawn([exe, "--office", dir, "install", "--resolve"], { cwd: seed, env, stdout: "ignore", stderr: "inherit" });
    if (await child.exited !== 0) {
      throw new Error("Failed to install the local Git collection");
    }
    // Pin both fixture policies once. Each case can edit its own lock independently.
    const pin = () => execFileSync(exe, ["--office", dir, "pin"], { cwd: dir, env });
    write(join(dir, "office.ts"), standardProgram("", "", JSON.stringify({ tools: noFirewallTools })));
    pin();
    copyFileSync(join(dir, "office.lock"), join(seed, "no-firewall.lock"));
    write(join(dir, "office.ts"), standardProgram());
    pin();
    write(`${ready}.new`, server.url.origin);
  } finally {
    await server.stop(true);
  }
  renameSync(`${ready}.new`, ready);
}

if (import.meta.main) {
  await prepare();
} else if (!existsSync(ready)) {
  // Build once at file load even for parallel test workers. A filtered run pays only for what it imports.
  execFileSync("flock", [join(base, "typed-seed.lock"), process.execPath, "--no-install", "--no-env-file", import.meta.path], {
    cwd: checkout, stdio: "inherit",
  });
}

function copy(source: string, destination: string) {
  execFileSync("cp", ["-a", "--reflink=auto", "--", source, destination]);
}

/**
 * A copy of the seed office. The installer option includes a private offline pnpm store for tests
 * that actually install or update. With `socketFirewall: false`, office.ts turns Socket Firewall off
 * for office's commands; the launcher still installs behind it.
 */
export async function typedProject({ withInstaller = false, socketFirewall = true }: { withInstaller?: boolean; socketFirewall?: boolean } = {}) {
  const root = mkdtempSync(join(base, "typed-case-"));
  const dir = join(root, "studio");
  const env = machine(root);
  copy(join(seed, "studio"), dir);
  if (!socketFirewall) {
    write(join(dir, "office.ts"), standardProgram("", "", JSON.stringify({ tools: noFirewallTools })));
    copyFileSync(join(seed, "no-firewall.lock"), join(dir, "office.lock"));
  }
  if (withInstaller) {
    for (const folder of ["data", "cache"]) {
      copy(join(seed, folder), join(root, folder));
    }
    installer(root, env, read(ready), true);
  }
  const installation = await run(Effect.gen(function* () {
    const policy = yield* projectPolicy(dir);
    if (!policy.lock) {
      throw new Error("Missing fixture lock");
    }
    const lock = yield* Effect.fromResult(parseLock(policy.lock));
    const graph = yield* Effect.fromResult(graphOf(policy, lock));
    return yield* recordInstallation(policy, graph, policy.lock);
  }).pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env }))));
  return { ...projectCase(root, dir, env), installation };
}

export function freshProject() {
  const root = mkdtempSync(join(base, "typed-case-"));
  const dir = join(root, "notes");
  const env = machine(root);
  execFileSync(exe, ["init", dir], { cwd: root, env });
  const project = projectCase(root, dir, env);
  const repo = join(seed, "core");
  const source = `git+${pathToFileURL(repo)}#${git(["rev-parse", "HEAD"], repo)}`;
  project.write("package.json", project.read("package.json").replace(`git+https://github.com/${toolRepository}.git#main`, source));
  return project;
}

function projectCase(root: string, dir: string, env: Machine) {
  const invoke = (...args: Array<string>) => {
    const child = Bun.spawnSync([exe, "--office", dir, ...args], { cwd: dir, env });
    return { status: child.exitCode, stdout: child.stdout.toString(), stderr: child.stderr.toString() };
  };
  const cli = (status: number, ...args: Array<string>) => {
    const result = invoke(...args);
    if (result.status !== status) {
      throw new Error(`office ${args.join(" ")}: expected ${status}, got ${result.status}\n${result.stdout}${result.stderr}`);
    }
    return result.stdout + result.stderr;
  };
  return {
    root, dir, env, home: env.HOME, bin: join(root, "bin"), exe, invoke, cli,
    read: (file: string) => read(join(dir, file)),
    write: (file: string, text: string, mode?: number) => write(join(dir, file), text, mode),
    [Symbol.dispose]: () => rmSync(root, { recursive: true, force: true }),
  };
}
