import { expect, test } from "bun:test";
import { mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Clock, Effect, Redacted, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import type { AppliedSettings } from "@office/core/sdk/applied-settings";
import { makeApps } from "../bridge/apps.ts";
import { serveBridge } from "../bridge/main.ts";

const login = () => Effect.map(Clock.currentTimeMillis, now => ({ token: Redacted.make("mock"), expires: now + 3_600_000 }));
const decode = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.Number, method: Schema.String }));

test("the Executor endpoint authorizes before discovery and enforces the synced selection on calls", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chatgpt-bridge-"));
  const snapshot = join(dir, "settings.json");

  type Applied = { connectors: Array<string>; bridge_port: number; executor_app?: boolean; opencode_mcp?: boolean; show_unselected_connectors?: boolean };

  // With executor selected, its (empty) settings are in the snapshot too.
  const apply = (settings: Applied, executor = true) => {
    const own = { "chatgpt-apps": settings } satisfies Record<string, AppliedSettings>;
    const packages = executor ? { ...own, executor: {} } : own;
    writeFileSync(snapshot, JSON.stringify({ packages }));
  };

  const configure = (executor: boolean, connectors: Array<string>) => apply({
    executor_app: executor, connectors, show_unselected_connectors: true, bridge_port: 0,
  });

  const calls: Array<string> = [];

  const upstream = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const msg = decode(await request.json());

      calls.push(msg.method);
      const tools = ["mail", "calendar"].map(name => ({ name: `${name}.list`, _meta: { connector_name: name, connector_id: `id-${name}` } }));

      return Response.json({ jsonrpc: "2.0", id: msg.id, result: msg.method === "tools/list" ? { tools } : { content: [] } });
    },
  });

  const program = Effect.gen(function* () {
    const apps = yield* makeApps(upstream.url.href, login);
    const server = yield* serveBridge(apps, snapshot, Redacted.make("fixture"), Redacted.make("plugin"), 0);

    const rpc = (method: string, params = {}, key = "fixture") => fetch(new URL("/mcp", server.url), {
      method: "POST", headers: { authorization: `Bearer ${key}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });

    const direct = (key: string, path: string, method = "POST") => fetch(new URL(path, server.url), {
      method, headers: { authorization: `Bearer ${key}` }, body: method === "GET" ? null : JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });

    yield* Effect.promise(async () => {
      configure(true, ["id-mail"]);
      expect((await rpc("tools/list", {}, "invalid")).status).toBe(401);
      expect(calls).toEqual([]);
      expect(await (await rpc("tools/list")).json()).toMatchObject({ result: { tools: [{ name: "mail.list" }] } });
      expect(await (await rpc("tools/call", { name: "mail.list" })).json()).toMatchObject({ result: { content: [] } });
      configure(true, []);
      expect(await (await rpc("tools/call", { name: "mail.list" })).json()).toMatchObject({ error: { code: -32_602 } });
      expect(await (await rpc("tools/list")).json()).toMatchObject({ result: { tools: [] } });
      configure(false, ["mail"]);
      expect((await rpc("tools/list")).status).toBe(404);

      expect((await direct("fixture", "/mcp/id-calendar")).status).toBe(401);
      expect(await (await direct("plugin", "/connectors", "GET")).json()).toHaveLength(2);
      expect(await (await direct("plugin", "/mcp/id-calendar")).json()).toMatchObject({ result: { tools: [{ name: "calendar.list" }] } });
      // With one route enabled, the other endpoint refuses requests.
      apply({ connectors: ["mail"], bridge_port: 0, executor_app: true });
      expect((await rpc("tools/list")).status).toBe(200);
      expect((await direct("plugin", "/mcp/id-mail")).status).toBe(404);
      apply({ connectors: ["mail"], bridge_port: 0 });
      expect(await (await direct("plugin", "/mcp/id-calendar")).json()).toMatchObject({ result: { tools: [] } });
      expect((await rpc("tools/list")).status).toBe(404);
      expect((await direct("plugin", "/mcp/id-mail")).status).toBe(200);
      apply({ connectors: ["mail"], bridge_port: 0, executor_app: true, opencode_mcp: true });
      expect((await rpc("tools/list")).status).toBe(200);
      expect((await direct("plugin", "/mcp/id-mail")).status).toBe(200);

      // The Nix service probes /ready even when both MCP routes are disabled.
      apply({ connectors: [], bridge_port: 0, executor_app: false, opencode_mcp: false });
      expect((await rpc("tools/list")).status).toBe(404);
      expect((await direct("plugin", "/mcp/office-readiness")).status).toBe(404);
      expect((await direct("fixture", "/ready", "GET")).status).toBe(401);
      expect((await direct("plugin", "/ready", "GET")).status).toBe(204);
      renameSync(snapshot, join(dir, "other.json"));
      symlinkSync("other.json", snapshot);
      expect((await direct("plugin", "/ready", "GET")).status).toBe(502);
      expect(calls).toEqual(["tools/list", "tools/call"]);
    });
  });

  try {
    await Effect.runPromise(program.pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer)));
  } finally {
    await upstream.stop(true);
    rmSync(dir, { recursive: true });
  }
});
