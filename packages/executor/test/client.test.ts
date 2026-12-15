import { expect, test } from "bun:test";
import { ConfigProvider, Effect, Redacted } from "effect";
import { failureOf, run } from "../../../test/support/effect.ts";
import { client, localKey } from "../client.ts";

test("requests stay on the selected origin, refuse redirects, redact failures and enforce GET-only checks", async () => {
  const paths: Array<string> = [];
  const token = "fixture-key";
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      paths.push(path);
      if (path === "/redirect") {
        return Response.redirect(new URL("/elsewhere", request.url).href, 307);
      }
      return new Response(`denied for ${request.headers.get("authorization")}`, { status: 401 });
    },
  });
  try {
    const connection = { url: server.url.origin, token: Redacted.make(token) };
    const call = client(connection);
    for (const path of ["http://example.com", "//example.com", "api/context"]) {
      expect((await failureOf(call("GET", path))).message).toContain("path");
    }
    expect((await failureOf(client(connection, true)("POST", "/write"))).message).toContain("only GET");
    expect((await failureOf(call("GET", "/redirect"))).status).toBe(307);
    const denied = await failureOf(call("GET", "/echo"));
    expect(denied.status).toBe(401);
    expect(denied.message).toBe("GET /echo: HTTP 401 denied for Bearer ***");
    expect(paths).toEqual(["/redirect", "/echo"]);
  } finally {
    await server.stop(true);
  }
});

test("an explicit token works without a machine file", async () => {
  const key = await run(localKey("/missing/office-executor.env").pipe(
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: { EXECUTOR_TOKEN: "override" } })),
  ));
  expect(key && Redacted.value(key.token)).toBe("override");
});