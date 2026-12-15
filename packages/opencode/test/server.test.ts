import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigProvider, Effect, Schema } from "effect";
import { cron } from "@office/core/cron/handles";
import { systemd } from "@office/core/systemd/handles";
import type { UnitFacts } from "@office/core/systemd/handles";
import { hostEnvironment, readUnit, writeUnit, unitProject, unitMise } from "../../../test/support/typed-unit.ts";
import { failureOf, run } from "../../../test/support/effect.ts";
import { applyHostSops } from "../../secrets/test/sops.fixture.ts";
import { clientManager, withClientManager } from "./client-manager.fixture.ts";
import { serverUnit, validateServer } from "../server.ts";
import { Settings } from "../settings.ts";

let root: string;
let facts: UnitFacts;
const url = "http://127.0.0.1:49374";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "managed-server-"));
  facts = {
    office: { dir: root, name: "test", launcher: "office" }, dir: root, machineData: root,
    launch: script => "ExecStart=" + script,
    executable: () => { throw Error("unexpected tool"); },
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
  for (const [provider, missing] of [["Cron", "systemd"], ["Systemd", "cron"]]) {
    writeFileSync(office, managed.replace("PROVIDERS", `yield* Office.${provider}();`));
    delete require.cache[office];
    const error = await failureOf(unitProject(root).pipe(Effect.provide(unitMise(root))));
    expect(error.message).toContain(missing);
    expect(error.message).toContain("server");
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
    return serverUnit({ url, after_upgrade: policy }).pipe(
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
    const validate = validateServer({ office: { ...facts.office, dir }, entries: gather.entries, machineData, phase: "up", settings });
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
    const validate = validateServer({ ...facts, entries: () => [], phase: "up", settings }).pipe(withClientManager(root));
    expect((await failureOf(validate)).message).toContain("stop its supervisor and listener");
    clientManager(root, process.pid);
    expect((await failureOf(validate)).message).toContain("see journalctl --user -u office-test-pkg-opencode.server.service");
  } finally {
    await server.stop(true);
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
  const { ready } = await run(serverUnit({ url: server.url.origin, after_upgrade: "hold" }).pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: { XDG_STATE_HOME: root } }))));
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
