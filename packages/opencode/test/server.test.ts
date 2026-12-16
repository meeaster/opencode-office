import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigProvider, Effect, FileSystem, Schema } from "effect";
import { cron } from "@office/core/cron/handles";
import { systemd } from "@office/core/systemd/handles";
import type { UnitFacts } from "@office/core/systemd/handles";
import { hostEnvironment, readUnit, writeUnit, unitProject, unitMise } from "../../../test/support/typed-unit.ts";
import { failureOf, run } from "../../../test/support/effect.ts";
import { applyHostSops } from "../../secrets/test/sops.fixture.ts";
import { clientManager, withClientManager } from "./client-manager.fixture.ts";
import { serverUnit, validateServer } from "../server.ts";
import { serverOrigin, writeServer } from "./server.fixture.ts";
import { Settings } from "../settings.ts";
import { fakeMachine } from "../../../test/support/host-machine.ts";

let root: string;
let facts: UnitFacts;
const url = "http://127.0.0.1:49374";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "managed-server-"));
  facts = {
    office: { dir: root, name: "test", launcher: "office" }, dir: root,
    launch: script => "ExecStart=" + script,
    executable: () => process.execPath,
  };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("cron and systemd are required only with a configured server", async () => {
  const office = join(root, "office.ts");
  writeUnit(root);
  const base = readFileSync(office, "utf8").replace("yield* Standard({});", `
    yield* Office.Tools(); yield* Office.MiseIntegration();
    PROVIDERS
    yield* Office.OpenCode(OPTIONS);`);
  writeFileSync(office, base.replace("PROVIDERS", "").replace("OPTIONS", "{}"));
  const project = await readUnit(root);
  expect(project.gather.entries(systemd.userUnits)).toHaveLength(0);
  expect(project.gather.entries(cron.jobs)).toHaveLength(0);
  const host = await run(hostEnvironment(project.office, project.gather.packages));
  expect(Object.fromEntries(host.environment.variables)).toMatchObject({ OPENCODE_DISABLE_AUTOUPDATE: "1" });
  const managed = base.replace("OPTIONS", JSON.stringify({ server: { url } }));
  // Cron alone is refused by its own requirement before OpenCode's setup runs.
  for (const [provider, missing] of [["Cron", "cron requires systemd"], ["Systemd", "server needs package cron"]]) {
    writeFileSync(office, managed.replace("PROVIDERS", `yield* Office.${provider}();`));
    delete require.cache[office];
    const error = await failureOf(unitProject(root).pipe(Effect.provide(unitMise(root))));
    expect(error.message).toContain(missing);
  }
});

test("render needs only files: binary replacement, merged config and ciphertext change LaunchInputs; upgrade policy does not", async () => {
  writeUnit(root, { standard: { opencode: { server: { url } }, secrets: { server: "store.json" } } });
  const { gather } = await readUnit(root);
  const bin = join(root, ".opencode/bin");
  mkdirSync(bin, { recursive: true });
  const binary = join(bin, "opencode");
  const fixed = new Date("1985-10-26T00:00:00Z");
  function rendered(policy: "hold" | "restart" = "hold", caller: Record<string, string> = {}) {
    return serverUnit({ url, after_upgrade: policy }, root).pipe(
      Effect.flatMap(unit => unit.render(facts, gather.entries)),
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: { HOME: root, ...caller } })),
    );
  }
  const digest = async () => (await run(rendered())).match(/^# LaunchInputs: ([\da-f]{64})$/m)?.[1];
  expect((await failureOf(rendered())).message).toContain("OpenCode isn't installed at ~/.opencode/bin/opencode");
  writeFileSync(binary, "fake");
  utimesSync(binary, fixed, fixed);
  const hashes = [await digest()];
  writeFileSync(binary + ".new", "fake");
  utimesSync(binary + ".new", fixed, fixed);
  renameSync(binary + ".new", binary);
  hashes.push(await digest());
  writeFileSync(join(root, "config.json"), '{"share":"disabled"}');
  hashes.push(await digest());
  writeFileSync(join(root, "store.json"), "encrypted contents");
  hashes.push(await digest());
  expect(new Set(hashes).size).toBe(4);
  const expected = await run(rendered());
  expect(expected).toContain(`Environment="SOPS_AGE_KEY_FILE=${root}/.config/sops/age/keys.txt"`);
  expect(expected).not.toContain("encrypted contents");
  expect(await run(rendered("restart"))).toBe(expected);
  expect(await run(rendered("hold", { OPENCODE_CHANNEL: "custom" }))).toContain('Environment="OPENCODE_CHANNEL=custom"');
  expect(await run(rendered("hold", { GH_CONFIG_DIR: "/elsewhere", TMPDIR: "/other", SOPS_AGE_KEY_FILE: "/another", OPENCODE_CHANNEL: "beta" }))).toBe(expected);
});

test("up refuses a caller identity different from the managed server's default before decrypting", async () => {
  const dir = join(root, "office");
  const home = join(root, "home");
  writeUnit(dir, { standard: { opencode: { server: { url } }, secrets: { server: "store.json" } } });
  const { gather } = await readUnit(dir);
  const { state, machineData } = await applyHostSops(dir);
  try {
    writeFileSync(join(dir, "store.json"), "not ciphertext");
    const settings = Schema.decodeUnknownSync(Settings)({ server: { url } });
    const validate = validateServer({ office: { ...facts.office, dir }, entries: gather.entries, machineData, phase: "up", settings, machine: fakeMachine() });
    const check = (env: Record<string, string>) => failureOf(validate.pipe(
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: { HOME: home, ...env } })),
    ));
    const message = `the managed OpenCode server uses ${home}/.config/sops/age/keys.txt`;
    expect((await check({ SOPS_AGE_KEY_FILE: join(home, "other-key") })).message).toContain(message);
    expect((await check({ XDG_CONFIG_HOME: join(home, "other-config") })).message).toContain(message);
    expect((await check({})).message).toContain("cannot decrypt store.json");
  } finally {
    rmSync(state, { recursive: true, force: true });
  }
});

test("up distinguishes a foreign listener from its own unresponsive unit", async () => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("another service") });
  try {
    clientManager(root);
    const settings = Schema.decodeUnknownSync(Settings)({ server: { url: server.url.origin } });
    const validate = validateServer({ ...facts, machineData: root, entries: () => [], phase: "up", settings, machine: fakeMachine() }).pipe(withClientManager(root));
    expect((await failureOf(validate)).message).toContain("stop its supervisor and listener");
    clientManager(root, process.pid);
    expect((await failureOf(validate)).message).toContain("see journalctl --user -u office-test-pkg-opencode.server.service");
  } finally {
    await server.stop(true);
  }
});

test("up admits a registered native listener only outside a systemd service", async () => {
  clientManager(root);
  let pid = process.pid;
  const listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ pid }) });
  try {
    const url = listener.url.origin;
    const settings = Schema.decodeUnknownSync(Settings)({ server: { url } });
    mkdirSync(join(root, "opencode"));
    writeFileSync(join(root, "opencode/service-custom.json"), JSON.stringify({ url, pid, password: "fixture" }));
    let group = "0::/user.slice/user-1000.slice/user@1000.service/app.slice/terminal.scope";
    const validate = validateServer({ ...facts, machineData: root, entries: () => [], phase: "up", settings, machine: fakeMachine() }).pipe(
      withClientManager(root),
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: { HOME: root, XDG_STATE_HOME: root, OPENCODE_CHANNEL: "custom" } })),
      Effect.updateService(FileSystem.FileSystem, fs => ({
        ...fs, readFileString: path => path === `/proc/${process.pid}/cgroup` ? Effect.succeed(group) : fs.readFileString(path),
      })),
    );
    await run(validate);
    pid++;
    expect((await failureOf(validate)).message).toContain("cannot verify OpenCode");
    pid--;
    group = "0::/user.slice/user-1000.slice/user@1000.service/app.slice/office-other-pkg-opencode.server.service/child";
    expect((await failureOf(validate)).message).toContain("belongs to office-other-pkg-opencode.server.service");
    group = "";
    expect((await failureOf(validate)).message).toContain("cannot determine systemd ownership");
  } finally {
    await listener.stop(true);
  }
});

test("ready requires a readable native registration, its origin and PID, and the authenticated API's matching PID", async () => {
  let reported = 110;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req =>
    new URL(req.url).pathname === "/api/info" && req.headers.get("authorization") === "Basic b3BlbmNvZGU6c2VjcmV0"
      ? Response.json({ pid: reported }) : new Response(null, { status: 403 }) });
  mkdirSync(join(root, "opencode"));
  const register = (pid = 110, url = server.url.origin, password = "secret") =>
    writeFileSync(join(root, "opencode/service.json"), JSON.stringify({ pid, url, password }));
  const { ready } = await run(serverUnit({ url: server.url.origin, after_upgrade: "hold" }, root).pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: { XDG_STATE_HOME: root } }))));
  try {
    expect(await ready({ facts, pid: 110 })).toBe(false);
    register();
    expect(await ready({ facts, pid: 110 })).toBe(true);
    register(111);
    expect(await ready({ facts, pid: 110 })).toBe(false);
    register(110, url);
    expect(await ready({ facts, pid: 110 })).toBe(false);
    register(110, server.url.origin, "wrong");
    expect(await ready({ facts, pid: 110 })).toBe(false);
    register();
    reported = 111;
    expect(await ready({ facts, pid: 110 })).toBe(false);
  } finally {
    await server.stop(true);
  }
});

test("unit start stops a verified native service and execs its replacement as the ready PID", async () => {
  const url = await serverOrigin();
  const { hostname, port } = new URL(url);
  const program = join(root, ".opencode/bin/opencode");
  mkdirSync(join(root, ".opencode/bin"), { recursive: true });
  writeServer(program, url, true);
  writeFileSync(join(root, "takeover.ts"), `import ${JSON.stringify(join(import.meta.dir, "takeover.fixture.ts"))};`);
  const env = { HOME: root, XDG_STATE_HOME: root, PATH: "/usr/bin:/bin" };
  const config = Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env }));
  const unit = await run(serverUnit({ url, after_upgrade: "hold" }, root).pipe(config));
  const text = await run(unit.render(facts, () => []).pipe(config));
  const variables = Object.fromEntries(text.split("\n").filter(line => line.startsWith("Environment=")).map(line => {
    const pair: string = JSON.parse(line.slice("Environment=".length).replaceAll("%%", "%"));
    return [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)];
  }));
  expect(text).toContain("RestartForceExitStatus=0");
  expect(text).toContain("StartLimitBurst=3");
  const incumbent = Bun.spawn([program, "serve", "--service", "--hostname", hostname, "--port", port], { env, stdout: "pipe" });
  try {
    expect((await incumbent.stdout.getReader().read()).done).toBe(false);
    const managed = Bun.spawn(["/bin/bash", join(import.meta.dir, "../scripts/serve.sh")], {
      cwd: root, env: { ...env, ...variables, FIXTURE_INCUMBENT: String(incumbent.pid) }, stdout: "pipe",
    });
    try {
      expect((await managed.stdout.getReader().read()).done).toBe(false);
      await incumbent.exited;
      expect(incumbent.signalCode).toBe("SIGTERM");
      expect(await unit.ready({ facts, pid: managed.pid })).toBe(true);
    } finally {
      managed.kill();
      await managed.exited;
    }
  } finally {
    incumbent.kill();
    await incumbent.exited;
  }
});
