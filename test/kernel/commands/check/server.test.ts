import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { runtime } from "../../../../src/commands/check/runtime.ts";
import { context } from "../../../../src/commands/check/context.ts";
import { officeToolLookup } from "../../../../src/commands/check/host.ts";
import { rootSession } from "../../../../src/commands/check/server.ts";
import { collectReports } from "../../../support/check-report.ts";
import { run } from "../../../support/effect.ts";
import { readUnit, writeUnit } from "../../../support/typed-unit.ts";

let rootDir: string;
let dir: string;
let server: ReturnType<typeof Bun.serve> | undefined;

beforeEach(() => {
  rootDir = mkdtempSync(join(tmpdir(), "office-check-server-"));
  dir = join(rootDir, "office");
});

afterEach(async () => {
  await server?.stop(true);
  server = undefined;
  rmSync(rootDir, { recursive: true, force: true });
});

/** An office with the plugins: clone plugprobe linked into the root's plugin folder, and a fake OpenCode answering `answers` by path. */
async function officeWith(answers: (folder: string) => Record<string, { readonly data: ReadonlyArray<unknown> }>) {
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => Response.json(answers(`${dir}/.opencode/plugins/`)[new URL(request.url).pathname] ?? { data: [] }) });
  writeUnit(dir, { standard: { opencode: {
    server: { url: `http://127.0.0.1:${server.port}` },
    plugins: [{ name: "plugprobe", repo: "file:///nowhere/plug.git", ref: "main" }],
  } } });
  mkdirSync(join(dir, ".office/plugins/plugprobe/.git"), { recursive: true });
  mkdirSync(join(dir, ".opencode/plugins"), { recursive: true });
  symlinkSync("../../.office/plugins/plugprobe", join(dir, ".opencode/plugins/plugprobe"));

  return readUnit(dir);
}

async function rootReports(project: Awaited<ReturnType<typeof readUnit>>) {
  const { office, gather } = project;
  const { report, lines } = collectReports();
  const { loaded } = await run(context(office, gather, project));
  const root = await run(rootSession(office, report, { loaded }, { auth: { authorization: "Basic x" }, opencode: office.opencode?.url ?? "", hasToken: false }));

  return { reports: lines(), root };
}

test("a plugin that failed to load, listed without an id, is named with its error, and fields check doesn't read are ignored", async () => {
  const project = await officeWith((folder) => ({
    "/api/agent": { data: [{ id: "build", name: "build", mode: "primary" }] },
    "/api/plugin": {
      data: [
        { id: "office", source: { type: "local", path: `${folder}office` }, features: { server: true }, state: { status: "active" } },
        { id: "opencode", source: { type: "local", path: `${folder}opencode` }, state: { status: "active" } },
        { id: "references", source: { type: "local", path: `${folder}references` }, state: { status: "active" } },
        { source: { type: "local", path: `${folder}plugprobe` }, features: { server: true }, state: { status: "failed", error: "Plugin must export a default definition with an id and an effect or setup function.", ref: "err_1" } },
        { id: "later", source: { type: "package", target: "later@1", outdated: true }, features: { server: true, gui: true }, state: { status: "active" }, added: { anything: 1 } },
      ],
    },
  }));

  const { reports, root } = await rootReports(project);

  expect(reports).toEqual([
    "ok   root: agents: build",
    "FAIL root: plugins: plugprobe failed: Plugin must export a default definition with an id and an effect or setup function.",
  ]);
  expect(root?.plugins.map((plugin) => plugin.id)).toEqual(["office", "opencode", "references", undefined, "later"]);
});

/** The root's reports with a saved Executor token, when the applied selection does or doesn't deliver the executor package's plugin. */
async function withToken(plugins: ReadonlyArray<string>, mcp: ReadonlyArray<unknown>) {
  const project = await officeWith((folder) => ({
    "/api/agent": { data: [{ id: "build" }] },
    "/api/plugin": { data: [...plugins, "plugprobe"].map(name => ({ id: name, source: { type: "local", path: `${folder}${name}` }, state: { status: "active" } })) },
    "/api/mcp": { data: mcp },
  }));
  const { report, lines } = collectReports();

  await run(rootSession(project.office, report, { loaded: { plugins: new Set(plugins), panels: new Map() } }, { auth: { authorization: "Basic x" }, opencode: project.office.opencode?.url ?? "", hasToken: true }));

  return lines();
}

test("with a token, an office whose selection has no executor plugin isn't checked or kept waiting for office-executor", async () => {
  const started = Date.now();

  expect(await withToken(["office"], [])).toEqual(["ok   root: agents: build", "ok   root: plugins: office, plugprobe active"]);
  expect(Date.now() - started).toBeLessThan(1500);
});

test("with a token and the executor plugin selected, check reports the office-executor server's state", async () => {
  expect(await withToken(["office", "executor"], [{ name: "office-executor", status: { status: "connected" } }])).toEqual([
    "ok   root: agents: build",
    "ok   root: plugins: office, executor, plugprobe active",
    "ok   root: office-executor MCP: connected",
  ]);
});
test("an answer check can't read is one line naming where it came from", async () => {
  const project = await officeWith(() => ({ "/api/agent": { data: [{ id: "build" }] }, "/api/skill": { data: [{ id: "a-skill" }] } }));
  const { reports, root } = await rootReports(project);

  expect(reports).toEqual(["ok   root: agents: build", `FAIL root: OpenCode: ${project.office.opencode?.url ?? ""}/api/skill: answer.data[0].path: Missing key`]);
  expect(root).toBeUndefined();
});

test("without a server, check still reports containers and Executor without probing OpenCode", async () => {
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => new URL(request.url).pathname === "/health" ? new Response("ok") : new Response("unexpected", { status: 404 }) });
  writeUnit(dir);
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "docker"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const path = process.env.PATH;
  const port = process.env.EXECUTOR_PORT;
  process.env.PATH = `${bin}:${path ?? ""}`;
  process.env.EXECUTOR_PORT = String(server.port);
  try {
    const project = await readUnit(dir);
    const { office, gather } = project;
    const { report, reports } = collectReports();
    const result = await run(runtime(office, report, await run(context(office, gather, project)), { running: Effect.succeed(["executor"]), lookup: await run(officeToolLookup(office)) }));
    expect(result).toBeUndefined();
    expect(reports.find(([, name]) => name === "containers")?.[2]).toBe("running: executor");
    expect(reports.find(([, name]) => name === "Executor")?.[0]).toBe(true);
    expect(reports.some(([, name]) => name === "OpenCode version")).toBe(false);
  } finally {
    if (path === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = path;
    }
    if (port === undefined) {
      delete process.env.EXECUTOR_PORT;
    } else {
      process.env.EXECUTOR_PORT = port;
    }
  }
});
