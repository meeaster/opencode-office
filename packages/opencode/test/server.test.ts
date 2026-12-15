import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigProvider, Effect, Schema } from "effect";
import { systemd } from "@office/core/systemd/handles";
import type { UnitFacts } from "@office/core/systemd/handles";
import { hostEnvironment, readUnit, writeUnit, unitProject, unitMise } from "../../../test/support/typed-unit.ts";
import { failureOf, run } from "../../../test/support/effect.ts";
import { clientManager } from "./client-manager.fixture.ts";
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

test("systemd is required only with a configured server", async () => {
  const office = join(root, "office.ts");
  writeUnit(root);
  const base = readFileSync(office, "utf8").replace("yield* Standard({});", `
    yield* Office.Tools(); yield* Office.MiseIntegration(); yield* Office.Cron();
    yield* Office.OpenCode(OPTIONS);`);
  writeFileSync(office, base.replace("OPTIONS", "{}"));
  const project = await readUnit(root);
  expect(project.gather.entries(systemd.userUnits)).toHaveLength(0);
  const host = await run(hostEnvironment(project.office, project.gather.packages));
  expect(Object.fromEntries(host.environment.variables)).toMatchObject({ OPENCODE_DISABLE_AUTOUPDATE: "1" });
  writeFileSync(office, base.replace("OPTIONS", JSON.stringify({ server: { url } })));
  delete require.cache[office];
  const error = await failureOf(unitProject(root).pipe(Effect.provide(unitMise(root))));
  expect(error.message).toMatch(/server.*systemd|systemd.*server/);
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
  expect(expected).not.toContain("encrypted contents");
  expect(await run(rendered("restart"))).toBe(expected);
  expect(await run(rendered("hold", { GH_CONFIG_DIR: "/elsewhere", TMPDIR: "/other", SOPS_AGE_KEY_FILE: "/another", OPENCODE_CHANNEL: "beta" }))).toBe(expected);
});

test("up distinguishes a foreign listener from its own unresponsive unit", async () => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("another service") });
  const path = process.env.PATH;
  process.env.PATH = root + ":" + path;
  try {
    clientManager(root);
    const settings = Schema.decodeUnknownSync(Settings)({ server: { url: server.url.origin } });
    const validate = validateServer({ ...facts, entries: () => [], phase: "up", settings });
    expect((await failureOf(validate)).message).toContain("stop its supervisor and listener");
    clientManager(root, process.pid);
    expect((await failureOf(validate)).message).toContain("see journalctl --user -u office-test-pkg-opencode.server.service");
  } finally {
    process.env.PATH = path;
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
