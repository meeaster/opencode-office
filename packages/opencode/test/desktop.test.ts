import { expect, test } from "bun:test";
import { join } from "node:path";
import { Effect, FileSystem, Latch, Queue, Result } from "effect";
import { TestClock } from "effect/testing";
import { connection } from "../desktop/server/local.ts";
import { run } from "../../../test/support/effect.ts";
import { handler } from "../desktop.ts";
import { snapshot } from "../desktop/server/api.ts";
import type { Get } from "../desktop/server/api.ts";
import { watch } from "../desktop/server/events.ts";

const office = { dir: "/studio", name: "studio", launcher: "office" };
const unit = () => Effect.succeed({ state: "active", pid: 123 });
const info = { pid: 123, version: "2.5.1" };
const local = (get: Get) => ({ address: "127.0.0.1:49374", pid: 123, get });
const data = (value: unknown) => Response.json({ data: value });
const jobsPath = "/api/experimental/job?status=running";
const details = (id: string, parentID?: string) => ({
  id, parentID, title: parentID ? "PRIVATE" : `Title of ${id}`, time: { created: 42 }, location: { directory: "/studio" },
});

test("scope credentials to the registered loopback origin and refuse redirects", () => run(Effect.scoped(Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();
  const calls: Array<string> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      calls.push(new URL(request.url).pathname);
      if (request.headers.get("authorization") !== `Basic ${btoa("opencode:fixture")}`) {
        return new Response("", { status: 401 });
      }
      return Response.redirect(new URL("/unexpected", request.url).href, 302);
    },
  });
  yield* Effect.addFinalizer(() => Effect.promise(() => server.stop(true)));
  const root = { ...office, dir };
  yield* fs.makeDirectory(join(dir, ".office/runtime"), { recursive: true });
  const apply = (url: string) => fs.writeFileString(join(dir, ".office/runtime/settings.json"), JSON.stringify({ packages: { opencode: { server: { url } } } }));
  yield* fs.writeFileString(join(dir, "office.ts"), "throw new Error()");
  const origin = `http://127.0.0.1:${server.port}`;
  yield* fs.makeDirectory(join(dir, "opencode"));
  yield* fs.writeFileString(join(dir, "opencode/service.json"), JSON.stringify({ url: origin, pid: 123, password: "fixture" }));
  yield* apply("http://example.com");
  expect(Result.isFailure(yield* Effect.result(connection(root, dir)))).toBe(true);
  yield* apply("http://127.0.0.1:1");
  expect((yield* connection(root, dir))?.get).toBeUndefined();
  yield* apply(origin);
  const local = yield* connection(root, dir);
  if (!local?.get) {
    return yield* Effect.fail(new Error("Missing fixture registration"));
  }
  const get = local.get;
  const response = yield* Effect.result(Effect.tryPromise(signal => get("/api/info", signal)));
  expect(Result.isFailure(response)).toBe(true);
  expect(calls).toEqual(["/api/info"]);
}))));

test("only explicit GET routes run the local probe", async () => {
  const handle = handler(await run(Queue.sliding<Get>(1)));
  for (const [method, path, status] of [["POST", "/snapshot", 405], ["GET", "/info", 404], ["GET", "/snapshot?path=/api/info", 404]] as const) {
    const request = new Request(`http://localhost${path}`, { method });
    expect((await run(handle({ office, request, path: new URL(request.url).pathname }))).status).toBe(status);
  }
});

test("never sends credentials for another unit or requests work from an unverified listener", async () => {
  const calls: Array<string> = [];
  const server = local(path => {
    calls.push(path);
    return Promise.resolve(Response.json({ ...info, pid: 999 }));
  });
  expect((await run(snapshot(office, undefined, true, unit))).state).toBe("unconfigured");
  expect((await run(snapshot(office, server, true, () => Effect.succeed({ state: "inactive" })))).state).toBe("inactive");
  expect((await run(snapshot(office, { ...server, pid: 999 }, true, unit))).state).toBe("registration");
  expect(calls).toEqual([]);
  expect((await run(snapshot(office, server, true, unit))).state).toBe("mismatch");
  expect(calls).toEqual(["/api/info"]);
});

test("a process change during the snapshot withholds all activity", async () => {
  let checks = 0;
  const server = local(async path => path === "/api/info" ? Response.json({ ...info, pid: checks++ === 0 ? 123 : 456 }) : data([]));
  const result = await run(snapshot(office, server, true, unit));
  expect(result.state).toBe("changed");
  expect(result).not.toHaveProperty("automations");
  expect(result).not.toHaveProperty("sessions");
});

test("a rejected recheck withholds work without claiming that the process changed", async () => {
  let first = true;
  const server = local(async path => {
    if (path !== "/api/info") {
      return data({});
    }
    if (!first) {
      return new Response("PRIVATE", { status: 401 });
    }
    first = false;
    return Response.json(info);
  });
  const result = await run(snapshot(office, server, false, unit));
  expect(result).toMatchObject({ state: "recheck", api: { error: "Authentication rejected (401)" } });
  expect(result).not.toHaveProperty("sessions");
});

test("running descendants and background jobs keep idle roots visible once, even beyond eight sessions", async () => {
  const children = Array.from({ length: 12 }, (_, i) => `ses_child${i}`);
  const jobs = [
    { kind: "shell", status: "running", sessionID: "ses_nested", command: "PRIVATE" },
    { kind: "subagent", status: "running", sessionID: "ses_agent", description: "PRIVATE" },
    { kind: "shell", status: "completed", sessionID: "ses_done" },
    { kind: "image", status: "running", sessionID: "ses_image" },
  ];
  const server = local(async path => {
    if (path === "/api/info") {
      return Response.json(info);
    }
    if (path === "/api/debug/location") {
      return Response.json([]);
    }
    if (path === "/api/session/active") {
      return data(Object.fromEntries(children.map(id => [id, { type: "running" }])));
    }
    if (path === jobsPath) {
      return data(jobs);
    }
    const id = path.slice("/api/session/".length);
    if (id === "ses_nested") {
      return data(details(id, "ses_middle"));
    }
    if (id === "ses_middle") {
      return data(details(id, "ses_shell"));
    }
    return data(details(id, children.includes(id) ? "ses_parent" : undefined));
  });
  const result = await run(snapshot(office, server, false, unit));
  expect(result).toMatchObject({ sessions: { rows: [
    { id: "ses_agent", title: "Title of ses_agent" },
    { id: "ses_parent", title: "Title of ses_parent" },
    { id: "ses_shell", title: "Title of ses_shell" },
  ] } });
  expect(JSON.stringify(result)).not.toContain("PRIVATE");
  jobs.length = 0;
  children.length = 0;
  expect(await run(snapshot(office, server, false, unit))).toMatchObject({ sessions: { rows: [] } });
});

test("a user shell in another loaded directory keeps its root active without an agent or job", async () => {
  const server = local(async path => {
    switch (path) {
      case "/api/info": return Response.json(info);
      case "/api/session/active": return data({});
      case jobsPath: return data([]);
      case "/api/debug/location": return Response.json([{ directory: "/studio" }, { directory: "/studio/site & docs" }]);
      case "/api/session/ses_user": return data(details("ses_user"));
      default: {
        const url = new URL(path, "http://localhost");
        if (url.pathname !== "/api/shell") {
          return new Response("", { status: 404 });
        }
        return data(url.searchParams.get("location[directory]") === "/studio/site & docs" ? [
          { status: "running", metadata: { background: true, sessionID: "ses_user" }, command: "PRIVATE" },
          { status: "running", metadata: {} },
          { status: "exited", metadata: { background: true, sessionID: "ses_done" } },
        ] : []);
      }
    }
  });
  const result = await run(snapshot(office, server, false, unit));
  expect(result).toMatchObject({ sessions: { rows: [{ id: "ses_user", title: "Title of ses_user" }] } });
  expect(JSON.stringify(result)).not.toContain("PRIVATE");
});

test("the row limit applies to roots and unresolved session IDs are never shown as roots", async () => {
  let denied = false;
  const server = local(async path => {
    if (path === "/api/info") {
      return Response.json(info);
    }
    if (path === jobsPath) {
      return data([]);
    }
    if (path === "/api/debug/location") {
      return Response.json([]);
    }
    if (path === "/api/session/active") {
      return data(Object.fromEntries(Array.from({ length: denied ? 1 : 513 }, (_, i) => [`ses_${i}`, { type: "running" }])));
    }
    return denied ? new Response("", { status: 403 }) : data(details(path.slice("/api/session/".length)));
  });
  expect(await run(snapshot(office, server, false, unit))).toMatchObject({
    sessions: { error: expect.stringContaining("513 active sessions") },
  });
  denied = true;
  expect(await run(snapshot(office, server, false, unit))).toMatchObject({
    sessions: { error: "Session details: Access denied (403)" },
  });
});

test("wire envelopes, child sessions, timer order and independent outcomes; private fields never cross Desktop", async () => {
  const timer = {
    name: "Checks", directory: "/studio/repos/site", status: "active", action: { type: "prompt", prompt: "PRIVATE" },
    trigger: { type: "cron", cron: "0 * * * *" }, tz: "Asia/Tokyo", lastOutput: "PRIVATE", state: "PRIVATE",
    lastOutcome: "failed", runCount: 0, nextDueAt: 500,
  };
  const server = local(async path => {
    switch (path) {
      case "/api/info": return Response.json({ ...info, address: "PRIVATE" });
      case "/api/debug/location": return Response.json([]);
      case jobsPath: return data([{ kind: "shell", status: "running", sessionID: "ses_root", command: "PRIVATE" }]);
      case "/api/session/active": return data({ ses_child: { type: "running" }, ses_root: { type: "running" } });
      case "/api/session/ses_child": return data(details("ses_child", "ses_root"));
      case "/api/session/ses_root": return data({ ...details("ses_root"), title: "  Check\nsite ", location: { directory: "/studio-other/PRIVATE" } });
      case "/api/experimental/automation": return data([
        { ...timer, id: "aut_event", trigger: { type: "event", event: "issue", server: "demo", args: { secret: "PRIVATE" } } },
        { ...timer, id: "aut_b" }, { ...timer, id: "aut_a" },
        { ...timer, id: "aut_first", nextDueAt: 100, running: true, trigger: { type: "every", every: "5 minutes" } },
      ]);
      default: return new Response("PRIVATE", { status: 403 });
    }
  });
  const result = await run(snapshot(office, server, true, unit));
  expect(JSON.stringify(result)).not.toContain("PRIVATE");
  expect(result).toMatchObject({
    state: "verified",
    sessions: { rows: [{ id: "ses_root", title: "Check site", directory: "Outside office" }] },
    automations: { rows: [
      { id: "aut_first", running: true, expression: "5 minutes" },
      { id: "aut_a", directory: "repos/site", outcome: "failed", count: 0, status: "active", zone: "Asia/Tokyo" },
      { id: "aut_b" }, { id: "aut_event", expression: "demo / issue", next: undefined },
    ] },
  });
});

test("idle, denied, invalid, unsupported and activity-only snapshots stay distinct", async () => {
  const calls: Array<string> = [];
  const server = local(async path => {
    calls.push(path);
    if (path === "/api/info") {
      return Response.json(info);
    }
    if (path === "/api/debug/location") {
      return Response.json([]);
    }
    return path === "/api/session/active" ? data({}) : path === jobsPath ? data([]) : new Response("PRIVATE", { status: 403 });
  });
  expect(await run(snapshot(office, server, false, unit))).toMatchObject({ sessions: { rows: [] } });
  expect(calls).not.toContain("/api/experimental/automation");
  expect(await run(snapshot(office, server, true, unit))).toMatchObject({ automations: { error: "Access denied (403)" } });
  const invalid = local(async path => path === "/api/info" ? Response.json(info) : path === "/api/session/active" ? data({ bogus: { type: "running" } }) : new Response("", { status: 404 }));
  expect(await run(snapshot(office, invalid, true, unit))).toMatchObject({ sessions: { error: "Invalid response" }, automations: { error: "Unsupported (404)" } });
});

test("the filtered subscription catches execution and status changes, ignoring heartbeats and unrelated events", async () => {
  const seen: Array<string | undefined> = [];
  const requests = await run(Queue.sliding<Get>(1));
  const paths: Array<string> = [];
  await run(Queue.offer(requests, async path => {
    paths.push(path);
    const chunks = [
      'data: {"type":"server.connected"}\n\n: heartbeat\n\ndata: {"type":"session.text.delta"}\n\ndata: {"type":"session.',
      'status","data":"PRIVATE"}\r\n\r\n',
      'data: {"type":"session.execution.started"}\n\n',
      'data: {"type":"session.execution.failed","data":{"error":"PRIVATE"}}\n\n',
      'data: {"type":"experimental.job.updated","data":{"command":"PRIVATE"}}\n\n',
      'data: {"type":"session.renamed"}\n\n',
    ];
    return new Response(new ReadableStream({ start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(new TextEncoder().encode(chunk));
      }
      controller.close();
    } }), { headers: { "Content-Type": "text/event-stream" } });
  }));
  const done = Latch.makeUnsafe();
  await run(Effect.scoped(Effect.gen(function* () {
    yield* Effect.forkScoped(watch(requests, key => {
      seen.push(key);
      if (seen.length === 7) {
        done.openUnsafe();
      }
    }));
    yield* done.await;
    yield* TestClock.adjust("3 seconds");
    expect(seen).toEqual([undefined, "activity", "activity", "activity", "activity", "activity", undefined, undefined]);
    const reconnect = Latch.makeUnsafe();
    yield* Queue.offer(requests, async () => {
      reconnect.openUnsafe();
      return new Response("", { status: 403 });
    });
    yield* reconnect.await;
  })).pipe(Effect.provide(TestClock.layer()), Effect.timeout(1000)));
  expect(paths).toHaveLength(1);
  const subscription = new URL(paths[0], "http://localhost");
  expect(subscription.pathname).toBe("/api/event");
  expect(subscription.searchParams.getAll("types")).toEqual([
    "session.status", "session.execution.started", "session.execution.succeeded",
    "session.execution.failed", "session.execution.interrupted", "experimental.job.updated", "session.renamed",
    "session.shell.started", "session.shell.ended",
  ]);
});
