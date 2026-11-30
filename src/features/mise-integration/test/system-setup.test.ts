import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { sync } from "../../../commands/sync.ts";
import { hostFolders } from "../../../../test/support/machine-folders.ts";
import { gatherPackages } from "../../../gather.ts";
import { grantConsent } from "../../machine/record.ts";
import { releaseMachine } from "../../../commands/compose.ts";
import { failureOf, run as runEffect } from "../../../../test/support/effect.ts";
import { systemPlatformVariable } from "../system.ts";
import { offerRestart, type Run, type RunResult, systemStep, verifySystems } from "../system-setup.ts";
import { Effect } from "effect";
import { definitionText, settingsSchema, sharedToolsLock, writePackage } from "../../../../test/support/test-package.ts";
import { readOffice } from "../../../../test/support/office.ts";

let dir: string;

let office: string;

let printed: string[];

let logged: ReturnType<typeof spyOn>;

const savedPlatform = process.env[systemPlatformVariable];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "office-system-setup-"));
  office = join(dir, "office");
  process.env[systemPlatformVariable] = "ubuntu-24.04-amd64-wsl";
  printed = [];
  logged = spyOn(console, "log").mockImplementation((line: string) => void printed.push(line));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  process.env[systemPlatformVariable] = savedPlatform;
  logged.mockRestore();
});

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

const ready = () => join(dir, "root/usr/bin/demo-browser");

/** An office with a local package `demo` whose system recipe is on, and a machine.toml with `machine`. */
function makeOffice({ demo = true, machine = "" } = {}): void {
  const opencode = "opencode:\n  mode: host\n  url: http://127.0.0.1:49999\n";

  write(join(office, "office.yaml"), `name: t\n${opencode}packages:\n${demo ? "  - name: demo\n    settings:\n      on: true\n" : "  []\n"}`);
  write(join(office, "machine.toml"), `[tools]\n${machine}`);
  write(join(office, "office.lock"), sharedToolsLock());
  writePackage(join(office, "packages/demo/office.ts"), definitionText(`{
    settings: ${settingsSchema({ on: false })},
    setup: ctx => recipes.add(ctx, {
      name: "demo", setting: "on", description: "Demo Browser", platforms: ["ubuntu-24.04-amd64-wsl"],
      prepare: "scripts/prepare.sh", verify: "scripts/verify.sh", bootstrap: "system/bootstrap.toml",
      ready: [${JSON.stringify(ready())}], env: { DEMO_BROWSER: "/usr/bin/demo-browser" },
    }),
  }`, 'const recipes = Registry.define({ id: "mise-integration.recipes", schema: Schema.Struct({}) });'));
  write(join(office, "packages/demo/scripts/prepare.sh"), "");
  write(join(office, "packages/demo/scripts/verify.sh"), "");
  write(join(office, "packages/demo/system/bootstrap.toml"), '[bootstrap.packages]\n"apt:demo-browser" = "latest"\n');
}

async function prepare(consent = true) {
  if (consent) await runEffect(grantConsent(await readOffice(office), ""));

  await runEffect(sync(await readOffice(office)));

  const loaded = await readOffice(office);

  return { loaded, installed: (await runEffect(gatherPackages(loaded, { machine: true }))).packages };
}

const plan = (actions: Record<string, string>) =>
  JSON.stringify({ resources: Object.entries(actions).map(([name, action]) => ({ id: { kind: "package", name }, action, current: action === "noop" ? "installed" : "missing" })), summary: { unchanged: Object.values(actions).filter((action) => action === "noop").length } });

type Call = { command: string[]; cwd?: string; terminal?: boolean; links: string[] };

/**
 * A fake machine: the prepare check, mise's plan and its apply answer from `state`, which an apply
 * moves to `after`. It records each call, with the links of the scoped mise config it saw.
 */
function machine(state: { check: RunResult; plan: RunResult }, after?: { check: RunResult; plan: RunResult }) {
  const calls: Call[] = [];
  let current = state;

  const run: Run = (command, { env, cwd, terminal }) => Effect.sync(() => {
    const conf = env?.MISE_CONFIG_DIR === undefined ? undefined : join(env.MISE_CONFIG_DIR, "conf.d");

    calls.push({ command, cwd, terminal, links: conf === undefined ? [] : readdirSync(conf).sort().map((name) => readlinkSync(join(conf, name))) });

    if (command.at(-1) === "--check") return current.check;

    if (command.includes("plan")) return current.plan;

    if (command.includes("--only")) {
      current = after ?? current;

      return { status: 0, stdout: "", stderr: "" };
    }

    return { status: 0, stdout: "verified it\n", stderr: "" };
  });

  return { run, calls };
}

const ok = (stdout = ""): RunResult => ({ status: 0, stdout, stderr: "" });

const pendingCheck: RunResult = { status: 100, stdout: "add Google's repository\n", stderr: "" };

// These tests share one synced office: none changes it but for the ready path, which each removes.
describe("in a synced office whose demo system recipe is on", () => {
  let shared: string;
  let fresh: string;
  let synced: Awaited<ReturnType<typeof prepare>>;

  beforeAll(async () => {
    dir = shared = mkdtempSync(join(tmpdir(), "office-system-setup-shared-"));
    office = join(dir, "office");
    process.env[systemPlatformVariable] = "ubuntu-24.04-amd64-wsl";
    makeOffice();
    synced = await prepare();
    process.env[systemPlatformVariable] = savedPlatform;
  });

  // The file's hooks give each test a folder of its own; these point it at the shared office instead.
  beforeEach(() => {
    fresh = dir;
    dir = shared;
    office = join(dir, "office");
  });

  afterEach(() => {
    rmSync(ready(), { force: true });
    dir = fresh;
    office = join(dir, "office");
  });

  // Gone, as the other tests' offices are, so their offices can manage the machine next.
  afterAll(() => {
    rmSync(shared, { recursive: true, force: true });
  });

  test("with nothing pending, setup asks nothing and runs no apply", async () => {
    const { loaded, installed } = synced;

    write(ready(), "");

    const { run, calls } = machine({ check: ok(), plan: ok(plan({ "apt:demo-browser": "noop" })) });
    const ask = () => Effect.die(new Error("asked"));

    expect(await runEffect(systemStep(loaded, installed, { mise: "mise", ask, run }))).toBe("ready");
    expect(calls.some((call) => call.command.includes("--only"))).toBe(false);
    expect(printed).toContain("System setup: nothing to do; the 1 packages and files this office declares are in place");
  });

  test("a hook mise lists as run is no change, but a ready path nothing accounts for is", async () => {
    const { loaded, installed } = synced;
    const withHook = JSON.stringify({ resources: [{ id: { kind: "hook", name: "pre-packages:1" }, action: "run", current: "not run" }, { id: { kind: "package", name: "apt:demo-browser" }, action: "noop" }], summary: { unchanged: 1 } });
    const { run } = machine({ check: ok(), plan: ok(withHook) });

    expect(await runEffect(systemStep(loaded, installed, { mise: "mise", ask: undefined, run }))).toBe("deferred");
    expect(printed[0]).toBe(`System setup: the office's packages and machine.toml declare system packages and files this machine lacks:\n  - package demo: ${ready()} is missing, though mise has nothing left to install`);

    write(ready(), "");

    expect(await runEffect(systemStep(loaded, installed, { mise: "mise", ask: undefined, run }))).toBe("ready");
  });

  test("declined, or without a terminal, setup applies nothing, even though the machine record holds unattended consent", async () => {
    const { loaded, installed } = synced;
    const { run, calls } = machine({ check: pendingCheck, plan: ok(plan({ "apt:demo-browser": "create" })) });

    expect(await runEffect(systemStep(loaded, installed, { mise: "mise", ask: () => Effect.succeed("no"), run }))).toBe("deferred");
    expect(await runEffect(systemStep(loaded, installed, { mise: "mise", ask: undefined, run }))).toBe("deferred");
    expect(calls.some((call) => call.command.includes("--only"))).toBe(false);
    expect(printed).toContain("System setup: not applied without a terminal, as it needs sudo; rerun office setup in a terminal to apply it. Tools that build against these packages can fail to install until then");
  });

  test("an apply that leaves something pending, or a check that fails, fails setup", async () => {
    const { loaded, installed } = synced;
    const stuck = machine({ check: ok(), plan: ok(plan({ "apt:demo-browser": "create" })) });

    expect((await failureOf(systemStep(loaded, installed, { mise: "mise", ask: () => Effect.succeed("yes"), run: stuck.run }))).message).toContain("System setup: applied, but these are still pending:");

    const broken = machine({ check: { status: 1, stdout: "", stderr: "not an apt machine" }, plan: ok(plan({})) });

    expect((await failureOf(systemStep(loaded, installed, { mise: "mise", ask: () => Effect.succeed("yes"), run: broken.run }))).message).toContain("package demo's scripts/prepare.sh --check failed: not an apt machine");
    expect(broken.calls.some((call) => call.command.includes("--only"))).toBe(false);
  });

  test("verification runs each block's verify script in a fresh shell holding only the office's environment file", async () => {
    const { loaded, installed } = synced;
    const { run, calls } = machine({ check: ok(), plan: ok(plan({})) });

    expect(await runEffect(verifySystems(loaded, installed, run))).toEqual({ ok: true, lines: ["package demo: not verified, as its system setup isn't applied"] });

    write(ready(), "");

    expect(await runEffect(verifySystems(loaded, installed, run))).toEqual({ ok: true, lines: ["package demo: verified: verified it"] });

    const command = calls.at(-1)?.command ?? [];

    expect(command.slice(0, 2)).toEqual(["env", "-i"]);
    expect(command).toContain("PATH=/usr/bin:/bin");
    expect(command.slice(-5)).toEqual(["-c", '. "$1" && exec bash "$2"', "sh", hostFolders().envFile, join(office, "packages/demo/scripts/verify.sh")]);

    const failing: Run = () => Effect.succeed({ status: 1, stdout: "", stderr: "launched something else\n" });

    expect(await runEffect(verifySystems(loaded, installed, failing))).toEqual({ ok: false, lines: ["package demo: FAILED: launched something else"] });
  });
});

test("a fresh machine: setup lists what is pending, applies it in the office's scope on yes, and checks that nothing is left", async () => {
  makeOffice({ machine: "", demo: true });
  write(join(office, "machine.toml"), '[tools]\n\n[bootstrap.packages]\n"apt:libclang-dev" = { os = "linux" }\n');

  const { loaded, installed } = await prepare();
  const { run, calls } = machine({ check: pendingCheck, plan: ok(plan({ "apt:demo-browser": "create", "apt:libclang-dev": "create" })) }, { check: ok(), plan: ok(plan({ "apt:demo-browser": "noop", "apt:libclang-dev": "noop" })) });
  const questions: string[] = [];

  // The apply installs what the ready path stands for.
  const applying: Run = (command, options) => {
    if (command.includes("--only")) write(ready(), "");

    return run(command, options);
  };

  expect(await runEffect(systemStep(loaded, installed, { mise: "/opt/mise", ask: (text) => (questions.push(text), Effect.succeed("yes")), run: applying }))).toBe("applied");
  expect(printed[0]).toBe(`System setup: the office's packages and machine.toml declare system packages and files this machine lacks:\n  - package demo: add Google's repository\n  - package apt:demo-browser: create (now missing)\n  - package apt:libclang-dev: create (now missing)`);
  expect(questions).toHaveLength(1);

  const apply = calls.find((call) => call.command.includes("--only"));

  expect(apply).toEqual({ command: ["/opt/mise", "bootstrap", "--only", "packages,files", "--yes"], cwd: "/", terminal: true, links: [join(office, ".office/mise/demo.toml"), join(office, "machine.toml")] });
  // mise read only the office's files when it planned, too.
  expect(calls.filter((call) => call.command.includes("plan")).every((call) => call.links.every((link) => link.startsWith(office)))).toBe(true);
  expect(printed.at(-1)).toBe("System setup: applied, and nothing is left to do");
});

test("machine.toml's packages alone are offered, without any package recipe", async () => {
  makeOffice({ demo: false });
  write(join(office, "machine.toml"), '[tools]\n\n[bootstrap.packages]\n"apt:nasm" = { os = "linux" }\n');

  const { loaded, installed } = await prepare();
  const { run, calls } = machine({ check: ok(), plan: ok(plan({ "apt:nasm": "create" })) });

  expect(await runEffect(systemStep(loaded, installed, { mise: "mise", ask: undefined, run }))).toBe("deferred");
  expect(calls.map((call) => call.command[0])).toEqual(["mise"]);
});

test("setup leaves the machine alone without consent, or with nothing declared", async () => {
  const { run, calls } = machine({ check: pendingCheck, plan: ok(plan({ x: "create" })) });

  makeOffice();
  // The machine stays the office's from the tests before: release it first.
  await runEffect(releaseMachine(await readOffice(office)));
  let state = await prepare(false);

  expect(await runEffect(systemStep(state.loaded, state.installed, { mise: "mise", ask: undefined, run }))).toBe("skipped");

  makeOffice({ demo: false });
  state = await prepare();

  expect(await runEffect(systemStep(state.loaded, state.installed, { mise: "mise", ask: undefined, run }))).toBe("skipped");
  expect(calls).toEqual([]);
  expect(printed).toEqual(["System setup: none here (this office doesn't manage this machine)", "System setup: none here (the office declares none)"]);
});

test("a stale managed server is offered a restart: accepted outside it restarts, inside it queues, declined or unattended it keeps serving", async () => {
  const stale = { unit: "office-t-opencode.service", pid: 42, inside: false };
  const restarted: number[] = [];
  const ops = (inside: boolean) => ({ stale: () => Effect.succeed({ ...stale, inside }), restart: (server: typeof stale) => Effect.sync(() => (restarted.push(server.pid), 43)) });

  expect(await runEffect(offerRestart(() => Effect.die(new Error("asked")), { stale: () => Effect.succeed(undefined), restart: () => Effect.die(new Error("restarted")) }))).toBeUndefined();

  expect(await runEffect(offerRestart(undefined, ops(false)))).toBeUndefined();
  expect(await runEffect(offerRestart(() => Effect.succeed("no"), ops(false)))).toBeUndefined();
  expect(restarted).toEqual([]);
  expect(printed.at(-1)).toBe("OpenCode: restart deferred; rerun office setup to restart it; until then it keeps serving as before (office check shows the restart as pending, not as a failure)");

  expect(await runEffect(offerRestart(() => Effect.succeed("yes"), ops(false)))).toBeUndefined();
  expect(restarted).toEqual([42]);
  expect(printed.at(-1)).toBe("OpenCode: restarted; PID 43 serves with the current settings");

  const questions: string[] = [];

  expect(await runEffect(offerRestart((text) => (questions.push(text), Effect.succeed("yes")), ops(true)))).toBe("queue");
  expect(restarted).toEqual([42]);
  expect(questions[0]).toContain("This terminal runs inside it, so the restart is queued as setup's last step");
});
