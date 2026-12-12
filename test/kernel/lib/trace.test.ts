import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Effect, Schema, Stream } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { ChildProcess } from "effect/process";
import { OfficeError } from "../../../src/office.ts";
import { git } from "../../support/git.ts";
import { sharedToolsLock } from "../../support/test-package.ts";
import { writeUnit } from "../../support/typed-unit.ts";
import { failureOf, run } from "../../support/effect.ts";
import { ActiveTrace, flushTrace, signalDeath } from "../../../src/lib/trace.ts";
import { UserSystemd } from "../../../src/features/systemd/user-systemd.ts";
import { GitHubReleases } from "../../../src/features/tools/github-releases.ts";
import { Mise } from "../../../src/features/tools/mise/mise.ts";
import { traceTarget } from "../../../src/lib/env.ts";
import { traced } from "../../../src/lib/traced.ts";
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

const folders: Array<string> = [];

afterEach(() => {
  delete process.env.OFFICE_TRACE;

  for (const folder of folders.splice(0)) {
    rmSync(folder, { recursive: true, force: true });
  }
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

  for (const value of ["trace.jsonl", "ftp://host/x", "https://"]) {
    expect(traceTarget(value)).toBeUndefined();
  }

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
  const bodies: Array<unknown> = [];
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

test("typed sync admission and publication share the worker trace under its parent process span", async () => {
  const dir = folder();
  const file = join(dir, "trace.jsonl");
  const office = join(dir, "office");
  git(["init", "--quiet", office]);
  writeUnit(office);
  writeFileSync(join(office, "office.lock"), sharedToolsLock("  core:bun: { version: 1.4.4 }"));
  process.env.OFFICE_TRACE = file;

  const script = `
    import { Effect } from "effect";
    import { run } from "./test/support/effect.ts";
    import { publishUnit, unitMise } from "./test/support/typed-unit.ts";
    import { traced } from "./src/lib/traced.ts";
    const dir = ${JSON.stringify(office)};
    await run(traced(publishUnit(dir).pipe(Effect.provide(unitMise(dir)))));
  `;
  const child = ChildProcess.make(process.execPath, ["--no-install", "--no-env-file", "-e", script], {
    cwd: toolPath(""), stdin: "ignore", stderr: "inherit",
  });
  const result = await run(withTracing({ kind: "file", path: file }, Effect.scoped(Effect.flatMap(child, handle => handle.exitCode))));
  expect(Number(result)).toBe(0);
  const written = spans(file);
  const worker = written.find(span => span.name === "office" && span.pid !== process.pid);
  expect(worker).toMatchObject({ status: "ok" });
  expect(new Set(written.map(span => span.traceId)).size).toBe(1);
  expect(written.find(span => span.spanId === worker?.parentSpanId)).toMatchObject({
    name: "process.run", pid: process.pid, role: "first", attributes: { "process.command": basename(process.execPath) },
  });
  for (const name of ["typed.gatherProject", "publication.publishProject"]) {
    expect(written.find(span => span.name === name)).toMatchObject({ pid: worker?.pid, status: "ok" });
  }
});

test("the CLI's services built on the platform run in the trace: UserSystemd's systemctl, Mise's runs and GitHubReleases' requests", async () => {
  const dir = folder();
  const file = join(dir, "trace.jsonl");
  const savedPath = process.env.PATH;
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("{}", { status: 404 }) });
  const { port } = server;

  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin/systemctl"), "#!/bin/sh\nexit 3\n");
  chmodSync(join(dir, "bin/systemctl"), 0o755);
  writeFileSync(join(dir, "bin/mise"), "#!/bin/sh\necho 2026.11.7\n");
  chmodSync(join(dir, "bin/mise"), 0o755);
  process.env.PATH = `${join(dir, "bin")}:/usr/bin:/bin`;
  process.env.OFFICE_GITHUB_API_URL = `http://127.0.0.1:${port}`;

  try {
    await run(withTracing({ kind: "file", path: file }, Effect.all([UserSystemd.use(systemd => systemd.isActive("x.service")), Mise.use(mise => mise.version(join(dir, "bin/mise"))), GitHubReleases.use(github => Effect.exit(github.release("o/r", "v1")))])));
  } finally {
    process.env.PATH = savedPath;
    delete process.env.OFFICE_GITHUB_API_URL;
    await server.stop(true);
  }
  const written = spans(file);
  const root = written.find(span => span.name === "office");
  const request = written.find(span => span.attributes["url.full"] === `http://127.0.0.1:${port}/repos/o/r/releases/tags/v1`);

  const runs = written.filter(span => span.name === "process.run");
  const miseRun = runs.find(span => span.attributes["process.command"] === "mise");

  expect(runs.find(span => span.attributes["process.command"] === "systemctl")).toMatchObject({ traceId: root?.traceId, attributes: { "process.args": "--user is-active" } });
  // Mise's run is a child of its operation's span, in the caller's trace: the live layer replaces neither the spawner nor the parent span.
  expect(miseRun).toMatchObject({ traceId: root?.traceId, attributes: { "process.args": "--version" } });
  expect(written.find(span => span.spanId === miseRun?.parentSpanId)?.name).toBe("Mise.version");
  expect(request?.traceId).toBe(root?.traceId);
  expect(written.find(span => span.spanId === request?.parentSpanId)?.name).toBe("GitHubReleases.release");
});

test("a signal untilSignal answers ends the open spans before the process ends by it", async () => {
  const file = join(folder(), "trace.jsonl");
  const script = `
    import { Effect, Runtime } from "effect";
    import { cliLayer } from "./src/lib/services.ts";
    import { withTracing } from "./src/lib/tracing.ts";
    import { untilSignal } from "./src/report/signals.ts";
    const body = Effect.sync(() => console.log("ready")).pipe(Effect.andThen(Effect.never), Effect.withSpan("command.body"));
    // The runner cli.ts uses, which keeps the process alive while the program runs: with a bare
    // runFork nothing holds the event loop, and the child could end on its own before the signal.
    const runMain = Runtime.makeRunMain(({ fiber, teardown }) => {
      fiber.addObserver(exit => teardown(exit, code => {
        if (code !== 0) process.exit(code);
      }));
    });
    runMain(withTracing({ kind: "file", path: ${JSON.stringify(file)} }, Effect.scoped(untilSignal(body)).pipe(Effect.withSpan("reported"))).pipe(Effect.provide(cliLayer)), { disableErrorReporting: true });
  `;
  const child = Bun.spawn([process.execPath, "--no-install", "-e", script], { cwd: toolPath(""), stdout: "pipe" });
  const reader = child.stdout.getReader();

  expect(new TextDecoder().decode((await reader.read()).value)).toBe("ready\n");
  child.kill("SIGTERM");
  await child.exited;

  // untilSignal ends the process by the signal, or with 143 when something else still answers it.
  expect(child.signalCode === "SIGTERM" || child.exitCode === 143).toBe(true);
  expect(spans(file).map(span => [span.name, span.status, span.attributes["office.processExited"]])).toEqual([["command.body", "interrupted", undefined], ["reported", "interrupted", true], ["office", "interrupted", true]]);
});

test("code that kills the process outside any fiber, as git's signal fallback does, still gets a file's open spans written", async () => {
  const file = join(folder(), "trace.jsonl");

  await run(withTracing({ kind: "file", path: file }, Effect.sync(() => signalDeath.endSpans()).pipe(Effect.withSpan("git.fallback"))));

  expect(spans(file).map(span => [span.name, span.status])).toEqual([["git.fallback", "interrupted"], ["office", "interrupted"]]);
});
