import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Mock } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { sync } from "../../../commands/sync.ts";
import { gatherPackages } from "../../../gather.ts";
import { grantConsent } from "../../machine/record.ts";
import { releaseMachine } from "../../../commands/compose.ts";
import { failureOf, run as runEffect } from "../../../../test/support/effect.ts";
import { systemPlatformVariable } from "../../../lib/env.ts";
import { offerRestart, systemStep, verifySystems } from "../system-setup.ts";
import { Effect } from "effect";
import type { Layer } from "effect";
import { MiseUnreadable } from "../../tools/mise/mise.ts";
import type { BootstrapResource, Mise } from "../../tools/mise/mise.ts";
import type { GatheredPackage } from "../../../gather.ts";
import type { Office } from "../../../office.ts";
import { fakeMise, miseFailure } from "../../../../test/support/mise.ts";
import { definitionText, settingsSchema, sharedToolsLock, writePackage } from "../../../../test/support/test-package.ts";
import { readOffice } from "../../../../test/support/office.ts";

let dir: string;

let office: string;

let printed: Array<string>;

let logged: Mock<typeof console.log>;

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
  const opencode = "opencode:\n  url: http://127.0.0.1:49999\n";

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
  if (consent) {
    await runEffect(grantConsent(await readOffice(office), ""));
  }

  await runEffect(sync(await readOffice(office)));

  const loaded = await readOffice(office);

  return { loaded, installed: (await runEffect(gatherPackages(loaded, { machine: true }))).packages };
}

const plan = (actions: Record<string, string>) => ({ resources: Object.entries(actions).map(([name, action]) => ({ kind: "package", name, action, current: action === "noop" ? "installed" : "missing" })), unchanged: Object.values(actions).filter((action) => action === "noop").length });

type Plan = { resources: ReadonlyArray<BootstrapResource>; unchanged: number };

/** What the demo package's prepare script answers to --check: its exit status and what it prints. */
type Check = { status: number; stdout?: string; stderr?: string };

/** Writes the demo package's prepare script so its --check answers `check`. */
function preparing({ status, stdout = "", stderr = "" }: Check): void {
  write(join(office, "packages/demo/scripts/prepare.sh"), `printf %b ${JSON.stringify(stdout)}\nprintf %b ${JSON.stringify(stderr)} >&2\nexit ${status}\n`);
}

/**
 * A fake machine: the prepare check answers `state.check`, mise's plan `state.plan`, and an apply
 * moves both to `after`. mise records each operation, with the files it was given.
 */
function machine(state: { check: Check; plan: Plan }, after?: { check: Check; plan: Plan }, applied = () => {}) {
  let current = state;

  preparing(current.check);

  const mise = fakeMise({}, {
    bootstrapPlan: () => Effect.sync(() => current.plan),
    bootstrap: () => Effect.sync(() => {
      applied();
      current = after ?? current;
      preparing(current.check);
    }),
  });

  return { layer: mise.layer, calls: mise.calls };
}

const ok = (stdout = ""): Check => ({ status: 0, stdout });

const pendingCheck: Check = { status: 100, stdout: "add Google's repository\n" };

/** `systemStep` on `mise`'s machine. */
const step = (loaded: Office, installed: Array<GatheredPackage>, options: Parameters<typeof systemStep>[2], mise: { layer: Layer.Layer<Mise> }) => systemStep(loaded, installed, options).pipe(Effect.provide(mise.layer));

const neverAsk = () => Effect.die(new Error("asked"));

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

    const mise = machine({ check: ok(), plan: plan({ "apt:demo-browser": "noop" }) });

    expect(await runEffect(step(loaded, installed, { mise: "mise", ask: neverAsk }, mise))).toBe("ready");
    expect(mise.calls.map((call) => call.operation)).toEqual(["bootstrapPlan"]);
    expect(printed).toContain("System setup: nothing to do; the 1 packages and files this office declares are in place");
  });

  test("a hook mise lists as run is no change, but a ready path nothing accounts for is", async () => {
    const { loaded, installed } = synced;
    const withHook = { resources: [{ kind: "hook", name: "pre-packages:1", action: "run", current: "not run" }, { kind: "package", name: "apt:demo-browser", action: "noop" }], unchanged: 1 };
    const mise = machine({ check: ok(), plan: withHook });

    expect(await runEffect(step(loaded, installed, { mise: "mise", ask: undefined }, mise))).toBe("deferred");
    expect(printed[0]).toBe(`System setup: the office's packages and machine.toml declare system packages and files this machine lacks:\n  - package demo: ${ready()} is missing, though mise has nothing left to install`);

    write(ready(), "");

    expect(await runEffect(step(loaded, installed, { mise: "mise", ask: undefined }, mise))).toBe("ready");
  });

  test("declined, or without a terminal, setup applies nothing, even though the machine record holds unattended consent", async () => {
    const { loaded, installed } = synced;
    const mise = machine({ check: pendingCheck, plan: plan({ "apt:demo-browser": "create" }) });

    expect(await runEffect(step(loaded, installed, { mise: "mise", ask: () => Effect.succeed("no") }, mise))).toBe("deferred");
    expect(await runEffect(step(loaded, installed, { mise: "mise", ask: undefined }, mise))).toBe("deferred");
    expect(mise.calls.some((call) => call.operation === "bootstrap")).toBe(false);
    expect(printed).toContain("System setup: not applied without a terminal, as it needs sudo; rerun office setup in a terminal to apply it. Tools that build against these packages can fail to install until then");
  });

  test("an apply that leaves something pending, or a check that fails, fails setup", async () => {
    const { loaded, installed } = synced;
    const stuck = machine({ check: ok(), plan: plan({ "apt:demo-browser": "create" }) });

    expect((await failureOf(step(loaded, installed, { mise: "mise", ask: () => Effect.succeed("yes") }, stuck))).message).toContain("System setup: applied, but these are still pending:");

    const broken = machine({ check: { status: 1, stderr: "not an apt machine" }, plan: plan({}) });

    expect((await failureOf(step(loaded, installed, { mise: "mise", ask: () => Effect.succeed("yes") }, broken))).message).toContain("package demo's scripts/prepare.sh --check failed: not an apt machine");
    expect(broken.calls.some((call) => call.operation === "bootstrap")).toBe(false);
    preparing(ok());
  });

  test("a plan mise fails or prints unreadably is a check that fails, naming what mise said", async () => {
    const { loaded, installed } = synced;
    const failed = fakeMise({}, { bootstrapPlan: () => Effect.fail(miseFailure("mise ERROR no bootstrap\n")) });
    const unreadable = fakeMise({}, { bootstrapPlan: () => Effect.fail(new MiseUnreadable({ json: true, issues: ["resources: Missing key"], stderr: "" })) });

    expect((await failureOf(step(loaded, installed, { mise: "mise", ask: undefined }, failed))).message).toBe("System setup: couldn't tell what is pending:\n  - mise bootstrap plan failed: mise ERROR no bootstrap");
    expect((await failureOf(step(loaded, installed, { mise: "mise", ask: undefined }, unreadable))).message).toBe("System setup: couldn't tell what is pending:\n  - mise bootstrap plan printed no plan office reads: resources: Missing key");
  });

  test("verification runs each block's verify script in a fresh shell holding only the office's environment file", async () => {
    const { loaded, installed } = synced;
    const verify = join(office, "packages/demo/scripts/verify.sh");

    // What the fresh shell has: the variables the environment file sets, and nothing of this process's.
    write(verify, 'printf "verified it with PATH=%s and %s\\n" "$PATH" "${OFFICE_TEST_ROOT:-no test root}"\n');
    expect(await runEffect(verifySystems(loaded, installed))).toEqual({ ok: true, lines: ["package demo: not verified, as its system setup isn't applied"] });

    write(ready(), "");

    const verified = await runEffect(verifySystems(loaded, installed));

    expect(verified.ok).toBe(true);
    expect(verified.lines).toEqual([expect.stringMatching(/^package demo: verified: verified it with PATH=\S*\/usr\/bin:\/bin\S* and no test root$/)]);

    write(verify, 'echo "launched something else" >&2\nexit 1\n');
    expect(await runEffect(verifySystems(loaded, installed))).toEqual({ ok: false, lines: ["package demo: FAILED: launched something else"] });
    write(verify, "");
  });
});

test("a fresh machine: setup lists what is pending, applies it in the office's scope on yes, and checks that nothing is left", async () => {
  makeOffice({ machine: "", demo: true });
  write(join(office, "machine.toml"), '[tools]\n\n[bootstrap.packages]\n"apt:libclang-dev" = { os = "linux" }\n');

  const { loaded, installed } = await prepare();
  // The apply installs what the ready path stands for.
  const applying = machine({ check: pendingCheck, plan: plan({ "apt:demo-browser": "create", "apt:libclang-dev": "create" }) }, { check: ok(), plan: plan({ "apt:demo-browser": "noop", "apt:libclang-dev": "noop" }) }, () => write(ready(), ""));
  const questions: Array<string> = [];

  expect(await runEffect(step(loaded, installed, { mise: "/opt/mise", ask: (text) => (questions.push(text), Effect.succeed("yes")) }, applying))).toBe("applied");
  expect(printed[0]).toBe(`System setup: the office's packages and machine.toml declare system packages and files this machine lacks:\n  - package demo: add Google's repository\n  - package apt:demo-browser: create (now missing)\n  - package apt:libclang-dev: create (now missing)`);
  expect(questions).toHaveLength(1);

  // mise reads only the office's files, in the order its global conf.d links them, to plan and to apply.
  const files = [join(office, ".office/mise/demo.toml"), join(office, ".office/mise/opencode.toml"), join(office, "machine.toml")];

  expect(applying.calls).toEqual([{ operation: "bootstrapPlan", args: ["/opt/mise", files] }, { operation: "bootstrap", args: ["/opt/mise", files] }, { operation: "bootstrapPlan", args: ["/opt/mise", files] }]);
  expect(printed.at(-1)).toBe("System setup: applied, and nothing is left to do");
});

test("machine.toml's packages alone are offered, without any package recipe", async () => {
  makeOffice({ demo: false });
  write(join(office, "machine.toml"), '[tools]\n\n[bootstrap.packages]\n"apt:nasm" = { os = "linux" }\n');

  const { loaded, installed } = await prepare();
  const mise = fakeMise({ bootstrap: plan({ "apt:nasm": "create" }) });

  expect(await runEffect(step(loaded, installed, { mise: "mise", ask: undefined }, mise))).toBe("deferred");
  expect(mise.calls).toEqual([{ operation: "bootstrapPlan", args: ["mise", [join(office, ".office/mise/opencode.toml"), join(office, "machine.toml")]] }]);
});

test("setup leaves the machine alone without consent, or with nothing declared", async () => {
  makeOffice();
  const mise = machine({ check: pendingCheck, plan: plan({ x: "create" }) });

  // The machine stays the office's from the tests before: release it first.
  await runEffect(releaseMachine(await readOffice(office)));
  let state = await prepare(false);

  expect(await runEffect(step(state.loaded, state.installed, { mise: "mise", ask: undefined }, mise))).toBe("skipped");

  makeOffice({ demo: false });
  state = await prepare();

  expect(await runEffect(step(state.loaded, state.installed, { mise: "mise", ask: undefined }, mise))).toBe("skipped");
  expect(mise.calls).toEqual([]);
  expect(printed).toEqual(["System setup: none here (this office doesn't manage this machine)", "System setup: none here (the office declares none)"]);
});

test("a stale managed server is offered a restart: accepted outside it restarts, inside it queues, declined or unattended it keeps serving", async () => {
  const stale = { unit: "office-t-opencode.service", pid: 42, inside: false };
  const restarted: Array<number> = [];
  const ops = (inside: boolean) => ({ stale: () => Effect.succeed({ ...stale, inside }), restart: (server: typeof stale) => Effect.sync(() => (restarted.push(server.pid), 43)) });

  expect(await runEffect(offerRestart(() => Effect.die(new Error("asked")), { stale: () => Effect.succeed(undefined), restart: () => Effect.die(new Error("restarted")) }))).toBeUndefined();

  expect(await runEffect(offerRestart(undefined, ops(false)))).toBeUndefined();
  expect(await runEffect(offerRestart(() => Effect.succeed("no"), ops(false)))).toBeUndefined();
  expect(restarted).toEqual([]);
  expect(printed.at(-1)).toBe("OpenCode: restart deferred; rerun office setup to restart it; until then it keeps serving as before (office check shows the restart as pending, not as a failure)");

  expect(await runEffect(offerRestart(() => Effect.succeed("yes"), ops(false)))).toBeUndefined();
  expect(restarted).toEqual([42]);
  expect(printed.at(-1)).toBe("OpenCode: restarted; PID 43 serves with the current settings");

  const questions: Array<string> = [];

  expect(await runEffect(offerRestart((text) => (questions.push(text), Effect.succeed("yes")), ops(true)))).toBe("queue");
  expect(restarted).toEqual([42]);
  expect(questions[0]).toContain("This terminal runs inside it, so the restart is queued as setup's last step");
});
