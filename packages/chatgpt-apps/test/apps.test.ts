import { expect, test } from "bun:test";
import { Clock, Effect, Redacted, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { makeApps, serveMcp } from "../bridge/apps.ts";

const tool = (name: string, id: string, label: string) => ({ name, inputSchema: { type: "object" }, _meta: { connector_id: id, connector_name: label } });
const login = () => Effect.map(Clock.currentTimeMillis, now => ({ token: Redacted.make("mock"), expires: now + 3_600_000 }));
const decode = Schema.decodeUnknownSync(Schema.Struct({
  id: Schema.Number, method: Schema.String, params: Schema.Struct({ cursor: Schema.optionalKey(Schema.String), name: Schema.optionalKey(Schema.String) }),
}));

test("paginates app tools, excludes internal connectors, and only forwards calls belonging to the route", async () => {
  const calls: Array<string> = [];

  const upstream = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const msg = decode(await req.json());

      if (msg.method === "tools/list") {
        const page = msg.params.cursor
          ? { tools: [tool("calendar.search", "cal", "Calendar"), tool("internal", "internal", "Safety Settings")] }
          : { tools: [tool("gmail.search", "mail", "Gmail")], nextCursor: "next" };

        return new Response(`data: ${JSON.stringify({ id: 1, result: page })}\n\n`, { headers: { "content-type": "text/event-stream" } });
      }

      if (msg.params.name) { calls.push(msg.params.name); }

      return Response.json({ id: msg.id, result: { content: [] } });
    },
  });

  const program = Effect.gen(function* () {
    const apps = yield* makeApps(upstream.url.href, login);

    const rpc = (method: string, params = {}) => serveMcp(apps, new Request("http://localhost/mcp/mail", {
      method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 8, method, params }),
    }), tool => tool._meta.connector_id === "mail").pipe(Effect.flatMap(response => Effect.promise(() => response.json())));

    expect((yield* apps.tools).map(t => t.name)).toEqual(["gmail.search", "calendar.search"]);
    expect(yield* rpc("tools/list")).toMatchObject({ result: { tools: [{ name: "gmail.search" }] } });
    expect(yield* rpc("tools/call", { name: "calendar.search" })).toMatchObject({ error: { code: -32_602 } });
    expect(yield* rpc("tools/call", { name: "gmail.search" })).toMatchObject({ result: { content: [] } });
    expect(calls).toEqual(["gmail.search"]);
  });

  try {
    await Effect.runPromise(program.pipe(Effect.provide(FetchHttpClient.layer)));
  } finally {
    await upstream.stop(true);
  }
});
