import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Clock, Effect, Redacted } from "effect";
import { FetchHttpClient } from "effect/http";
import type { AppliedSettings } from "@office/core/sdk/applied-settings";
import { appliedSettingsPath } from "@office/core/sdk/applied-settings";
import type { UnitFacts } from "@office/core/systemd/handles";
import { makeApps } from "../bridge/apps.ts";
import { serveBridge } from "../bridge/main.ts";
import { bridgeReady, bridgeUnit, bundle, startScript, unitText } from "../service.ts";
import type { Key, KeyReader } from "../service.ts";

const facts = (dir: string): UnitFacts => ({
  office: { dir, name: "test", launcher: "office" },
  machineData: join(dir, "state/data/chatgpt-apps"),
  dir: join(dir, "packages/chatgpt-apps"),
  launch: script => `Environment="HOME=/home/fixture"\nExecStart="/bin/bash" "-ec" "launch ${script}"`,
  executable: () => "",
});

test("the bridge runs the packaged script and restarts on script or bundle changes", () => {
  const known = facts("/office");

  expect(unitText(known)).toBe("[Unit]\nDescription=ChatGPT connector MCP service\n\n[Service]\nType=exec\nEnvironment=\"HOME=/home/fixture\"\nExecStart=\"/bin/bash\" \"-ec\" \"launch services/start-bridge.sh\"\nUMask=0077\nRestart=on-failure\nRestartSec=5\n\n[Install]\nWantedBy=default.target\n");
  const unit = bridgeUnit(41_442, { executor: true, direct: false }, () => Effect.succeed(Redacted.make("unused")));

  expect(unit.id).toBe("bridge");
  expect(unit.restartWhenChanged).toEqual([startScript, bundle]);
  expect([startScript, bundle]).toEqual(["services/start-bridge.sh", "bridge/dist/main.js"]);
});

test("ready means this process's only loopback listener answers a local authenticated initialize on each enabled route, never ChatGPT", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chatgpt-ready-"));
  const keys: Record<Key, string> = { CHATGPT_APPS_BRIDGE_KEY: "executor-key", CHATGPT_APPS_OPENCODE_KEY: "direct-key" };
  const upstream: Array<string> = [];

  const apply = (settings: Record<string, AppliedSettings[string]>, executor = true) => {
    const own: AppliedSettings = { connectors: ["gmail"], bridge_port: 0, ...settings };
    const packages = executor ? { "chatgpt-apps": own, executor: {} } : { "chatgpt-apps": own };

    mkdirSync(join(dir, ".office/runtime"), { recursive: true });
    writeFileSync(join(dir, appliedSettingsPath), JSON.stringify({ packages }));
  };

  const program = Effect.gen(function* () {
    const login = () => Effect.map(Clock.currentTimeMillis, now => (upstream.push("login"), { token: Redacted.make("unused"), expires: now + 60_000 }));
    const apps = yield* makeApps("http://127.0.0.1:9/never", login);
    const server = yield* serveBridge(apps, dir, Redacted.make(keys.CHATGPT_APPS_BRIDGE_KEY), Redacted.make(keys.CHATGPT_APPS_OPENCODE_KEY), 0);
    const port = server.port ?? 0;
    const key: KeyReader = (_facts, name) => Effect.succeed(Redacted.make(keys[name]));
    const ready = (routes: { executor: boolean; direct: boolean }, pid = process.pid, using = key) => bridgeReady(using, facts(dir), pid, port, routes);
    const status = (path: string, init: RequestInit) => Effect.promise(() => fetch(`http://127.0.0.1:${port}${path}`, init)).pipe(Effect.map(response => response.status));

    apply({ executor_app: true });
    expect(yield* ready({ executor: true, direct: false })).toBe(true);
    expect(yield* ready({ executor: true, direct: false }, 1)).toBe(false);
    expect(yield* ready({ executor: true, direct: false }, process.pid, () => Effect.succeed(Redacted.make("wrong")))).toBe(false);
    // The routes the unit expects must be the ones the bridge serves.
    expect(yield* ready({ executor: false, direct: true })).toBe(false);

    apply({});
    expect(yield* ready({ executor: false, direct: true })).toBe(true);
    apply({ executor_app: true, opencode_mcp: true });
    expect(yield* ready({ executor: true, direct: true })).toBe(true);

    // Both routes off: both MCP endpoints stay refused, and the authenticated readiness check answers.
    apply({ executor_app: false, opencode_mcp: false });
    expect(yield* status("/mcp", { method: "POST", headers: { authorization: "Bearer executor-key" }, body: "{}" })).toBe(404);
    expect(yield* status("/mcp/office-readiness", { method: "POST", headers: { authorization: "Bearer direct-key" }, body: "{}" })).toBe(404);
    expect(yield* status("/ready", { headers: { authorization: "Bearer executor-key" } })).toBe(401);
    expect(yield* ready({ executor: false, direct: false })).toBe(true);
    expect(yield* ready({ executor: false, direct: false }, 1)).toBe(false);

    // systemd's probe, as office up runs it.
    const unit = bridgeUnit(port, { executor: false, direct: false }, key);

    expect(yield* Effect.promise(async () => unit.ready?.({ pid: process.pid, facts: facts(dir) }))).toBe(true);

    expect(upstream).toEqual([]);
  });

  try {
    await Effect.runPromise(program.pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
