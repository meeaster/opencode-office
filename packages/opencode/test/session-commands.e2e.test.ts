import { expect, test } from "bun:test";
import { join } from "node:path";
import { Schema } from "effect";
import { clientManager } from "./client-manager.fixture.ts";
import { fixture, write } from "./opencode-scope.fixture.ts";

test("package commands sign in to the configured native service and measure the caller's directory", async () => {
  using f = await fixture();
  const folders: Array<string> = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    if (req.headers.get("authorization") !== `Basic ${Buffer.from("opencode:fixture").toString("base64")}`) {
      return new Response(null, { status: 401 });
    }
    const path = new URL(req.url).pathname;
    if (path === "/api/pair") {
      return Response.json({ code: "one-time", expires_in: 300 });
    }
    if (path.endsWith("/instructions/entries")) {
      return Response.json({ data: [{ key: "workspace", value: "ready" }] });
    }
    if (path === "/api/session" && req.method === "POST") {
      const body = Schema.decodeUnknownSync(Schema.Struct({ location: Schema.Struct({ directory: Schema.String }) }))(await req.json());
      folders.push(body.location.directory);
      return Response.json({ data: { id: "ses_fixture" } });
    }
    if (path.endsWith("/message")) {
      return Response.json({ data: [{ type: "assistant", finish: "stop", tokens: { input: 10, output: 1, cache: { read: 0, write: 0 } } }] });
    }
    return Response.json({ data: [] });
  } });
  try {
    expect(await f.run(["opencode", "pair"], 1)).toContain("no OpenCode server configured");
    f.select(undefined, server.url.origin);
    expect(await f.run(["instructions", "--session", "ses_fixture"], 1)).toContain("office opencode instructions --session <id>");
    const probe = ["opencode", "context", "probe"];
    expect(await f.run(probe, 1)).toContain("usage: office opencode context probe --model");
    expect(await f.run([...probe, "--model", "typo"], 1)).toContain("typo is not a model");
    expect(await f.run([...probe, "--model", "valid/model", "."], 1)).toContain("usage: office opencode context probe --model");
    const file = join(f.env.XDG_STATE_HOME, "opencode/service.json");
    write(file, JSON.stringify({ pid: process.pid, url: server.url.origin.replace("127.0.0.1", "localhost"), password: "fixture" }));
    f.env.PATH = f.home + ":" + f.env.PATH;
    clientManager(f.home);
    expect(await f.run(["opencode", "pair"], 1)).toContain("is not running; run office up");
    clientManager(f.home, process.pid);
    expect(await f.run(["opencode", "pair", "--origin", "https://desktop.example"])).toContain("https://desktop.example/auth/connect/one-time");
    expect(await f.run(["opencode", "instructions", "--session", "ses_fixture"])).toContain("## workspace\n\nready");
    expect(await f.run(["opencode", "context", "probe", "--model=fixture/tiny"], 0, f.repo)).toContain("office adds");
    expect(folders).toHaveLength(2);
    expect(folders[1]).toBe(f.repo);
    write(file, JSON.stringify({ pid: process.pid, url: "http://127.0.0.1:1", password: "other" }));
    expect(await f.run(["opencode", "pair"], 1)).toContain("not the configured server");
  } finally {
    await server.stop(true);
  }
});
