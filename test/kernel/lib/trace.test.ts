import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Schema, Stream } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { ChildProcess } from "effect/process";
import { sync } from "../../../src/commands/sync.ts";
import { OfficeError } from "../../../src/office.ts";
import { git } from "../../support/git.ts";
import { readOffice } from "../../support/office.ts";
import { definitionText, writePackage } from "../../support/test-package.ts";
import { failureOf, run } from "../../support/effect.ts";
import { ActiveTrace, flushTrace } from "../../../src/lib/trace.ts";
import { traced, traceTarget } from "../../../src/lib/traced.ts";
import { parentSpan, processCommand, processRole, withTracing } from "../../../src/lib/tracing.ts";
import { toolPath } from "../../../src/tool.ts";

const Line = Schema.Struct({
  name: Schema.String,
  traceId: Schema.String,
  spanId: Schema.String,
  parentSpanId: Schema.NullOr(Schema.String),
  startMs: Schema.Number,
  durationMs: Schema.Number,
  status: Schema.String,
  error: Schema.optional(Schema.Struct({ tag: Schema.String, message: Schema.String })),
  attributes: Schema.Record(Schema.String, Schema.Unknown),
  pid: Schema.Number,
  role: Schema.String,
});

const folders: string[] = [];

afterEach(() => {
  delete process.env.OFFICE_TRACE;

  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function folder() {
  const dir = mkdtempSync(join(tmpdir(), "office-trace-"));

  folders.push(dir);

  return dir;
}

const spans = (file: string) => readFileSync(file, "utf8").trimEnd().split("\n").map(line => Schema.decodeUnknownSync(Schema.fromJsonString(Line))(line));

test("OFFICE_TRACE is an absolute file path or an http(s) URL; anything else is refused naming the variable", async () => {
  expect(traceTarget("/tmp/trace.jsonl")).toEqual({ kind: "file", path: "/tmp/trace.jsonl" });
  expect(traceTarget("http://127.0.0.1:4318/")).toEqual({ kind: "otlp", url: "http://127.0.0.1:4318" });

  for (const value of ["trace.jsonl", "ftp://host/x", "https://"]) expect(traceTarget(value)).toBeUndefined();

  process.env.OFFICE_TRACE = "trace.jsonl";
  expect((await failureOf(traced(Effect.void))).message).toBe("OFFICE_TRACE is neither an absolute file path nor an http:// or https:// URL");

  delete process.env.OFFICE_TRACE;
  expect(await run(traced(Effect.service(ActiveTrace)))).toBeUndefined();
});

test("a process's role and command come from its worker flags, never its other arguments", () => {
  expect([processRole(["sync"]), processCommand(["--office", "/o", "sync", "--verbose"])]).toEqual(["first", "sync"]);
  expect([processRole(["--package-reader", "/o", "--full-sync", "/o"]), processCommand(["--package-reader", "/o", "--full-sync", "/o"])]).toEqual(["reader", "--full-sync"]);
  expect([processRole(["--package-admission", "/tmp/stage"]), processCommand(["--package-admission", "/tmp/stage"])]).toEqual(["admission", ""]);
  expect(parentSpan("00-0123456789abcdef0123456789abcdef-0123456789abcdef-01")).toMatchObject({ traceId: "0123456789abcdef0123456789abcdef", spanId: "0123456789abcdef" });
  expect(parentSpan("garbage")).toBeUndefined();
});

test("each ended span is a JSON line: its place in the trace, times, status with the failure's tag and message, attributes and process", async () => {
  const file = join(folder(), "trace.jsonl");
  const program = Effect.gen(function* () {
    yield* Effect.void.pipe(Effect.withSpan("child.ok", { attributes: { count: 2, url: "https://user:token@example.com/x" } }));
    yield* Effect.exit(Effect.fail(new OfficeError({ message: "no https://user:secret@example.com" })).pipe(Effect.withSpan("child.failed")));
    yield* Effect.exit(Effect.interrupt.pipe(Effect.withSpan("child.interrupted")));
  });

  await run(withTracing({ kind: "file", path: file }, program));
  const written = spans(file);
  const root = written.find(span => span.name === "office");

  expect(written.map(span => [span.name, span.status, span.error])).toEqual([
    ["child.ok", "ok", undefined],
    ["child.failed", "failed", { tag: "OfficeError", message: "no https://***@example.com" }],
    ["child.interrupted", "interrupted", undefined],
    ["office", "ok", undefined],
  ]);
  expect(root).toMatchObject({ parentSpanId: null, pid: process.pid, role: "first", attributes: { "office.role": "first", "office.pid": process.pid } });
  expect(written[0]).toMatchObject({ traceId: root?.traceId, parentSpanId: root?.spanId, attributes: { count: 2, url: "https://***@example.com/x" } });
  expect(root?.startMs).toBeGreaterThan(Date.now() - 60_000);
  expect(root?.durationMs).toBeGreaterThanOrEqual(written[0].durationMs);
});

test("a child process is a span naming the program and two arguments, and an office it starts joins the trace under it", async () => {
  const file = join(folder(), "trace.jsonl");
  const printParent = ChildProcess.make("sh", ["-c", "printf %s \"$OFFICE_TRACEPARENT\"", "https://user:token@example.com/repo.git", "--secret-flag"], { detached: false, stdin: "ignore" });
  const exact = ChildProcess.make("sh", ["-c", "printf %s \"${OFFICE_TRACEPARENT-unset}\""], { env: { PATH: process.env.PATH }, detached: false, stdin: "ignore" });
  const output = (command: typeof printParent) => Effect.scoped(Effect.flatMap(command, child => Stream.mkString(Stream.decodeText(child.stdout))));

  const [inherited, given] = await run(withTracing({ kind: "file", path: file }, Effect.all([output(printParent), output(exact)])));
  const runs = spans(file).filter(span => span.name === "process.run");

  expect(runs.map(span => span.attributes)).toEqual([{ "process.command": "sh", "process.args": "-c printf %s \"$OFFICE_TRACEPARENT\"" }, { "process.command": "sh", "process.args": "-c printf %s \"${OFFICE_TRACEPARENT-unset}\"" }]);
  expect(inherited).toBe(`00-${runs[0].traceId}-${runs[0].spanId}-01`);
  // A command given an exact environment keeps it.
  expect(given).toBe("unset");
});

test("a process that exits inside its spans records them as interrupted", () => {
  const file = join(folder(), "trace.jsonl");
  const script = `
    import * as BunServices from "@effect/platform-bun/BunServices";
    import { Effect } from "effect";
    import { withTracing } from "./src/lib/tracing.ts";
    const exits = Effect.sync(() => process.exit(130)).pipe(Effect.withSpan("command.body"));
    Effect.runFork(withTracing({ kind: "file", path: ${JSON.stringify(file)} }, exits).pipe(Effect.provide(BunServices.layer)));
  `;
  const exited = Bun.spawnSync([process.execPath, "--no-install", "-e", script], { cwd: toolPath("") });

  expect(exited.exitCode).toBe(130);
  expect(spans(file).map(span => [span.name, span.status, span.attributes["office.processExited"]])).toEqual([["command.body", "interrupted", true], ["office", "interrupted", true]]);
});

test("the reporter's flush ends the open spans before the process ends itself", async () => {
  const file = join(folder(), "trace.jsonl");

  await run(withTracing({ kind: "file", path: file }, flushTrace.pipe(Effect.withSpan("reported"))));

  expect(spans(file).map(span => [span.name, span.status])).toEqual([["reported", "interrupted"], ["office", "interrupted"]]);
});

test("OTLP: the spans reach the collector at the base URL's /v1/traces, flushed before the program returns", async () => {
  const bodies: unknown[] = [];
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async request => {
    bodies.push({ path: new URL(request.url).pathname, body: await request.json() });

    return new Response("{}", { headers: { "content-type": "application/json" } });
  } });

  try {
    await run(withTracing({ kind: "otlp", url: `http://127.0.0.1:${server.port}` }, Effect.void.pipe(Effect.withSpan("inner"))));
  } finally {
    await server.stop(true);
  }

  expect(JSON.stringify(bodies)).toContain("\"/v1/traces\"");
  expect(JSON.stringify(bodies)).toContain("\"name\":\"inner\"");
  expect(JSON.stringify(bodies)).toContain("\"name\":\"office\"");
});

test("an HTTP request is a client span with its URL, never its authorization header or the URL's credentials", async () => {
  const file = join(folder(), "trace.jsonl");
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") });
  const { port } = server;
  const request = HttpClientRequest.get(`http://user:token@127.0.0.1:${port}/releases`).pipe(HttpClientRequest.setHeader("authorization", "Bearer secret"));

  try {
    await run(withTracing({ kind: "file", path: file }, HttpClient.execute(request).pipe(Effect.scoped)));
  } finally {
    await server.stop(true);
  }
  const text = readFileSync(file, "utf8");
  const sent = spans(file).find(span => span.attributes["http.request.method"] === "GET");

  expect(sent?.attributes["url.full"]).toBe(`http://***@127.0.0.1:${port}/releases`);
  expect(text).not.toContain("secret");
  expect(text).not.toContain("token@");
});

test("a sync's admission evaluator joins the first process's trace under the span that runs it", async () => {
  const dir = folder();
  const file = join(dir, "trace.jsonl");
  const office = join(dir, "office");

  git(["init", "--quiet", office]);
  writeFileSync(join(office, "office.yaml"), "name: t\nopencode: { mode: host, url: http://127.0.0.1:49374 }\npackages:\n  - name: notes\n");
  writePackage(join(office, "packages/notes/office.ts"), definitionText("{}"));
  process.env.OFFICE_TRACE = file;

  const read = await readOffice(office);

  await run(withTracing({ kind: "file", path: file }, sync(read, { scope: "packages" })));
  const written = spans(file);
  const admission = written.find(span => span.name === "office" && span.role === "admission");
  const runs = written.find(span => span.spanId === admission?.parentSpanId);

  expect(new Set(written.map(span => span.traceId)).size).toBe(1);
  expect(admission?.pid).not.toBe(process.pid);
  // From sources the program is Bun, and its arguments the CLI's path.
  expect(runs).toMatchObject({ name: "process.run", pid: process.pid, role: "first", attributes: { "process.command": "bun" } });
});
