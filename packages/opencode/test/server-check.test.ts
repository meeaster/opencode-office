import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ConfigProvider, Effect, Schema } from "effect";
import { officeInfo } from "../../../src/lifecycle-inputs.ts";
import { runtimeChecks } from "../runtime-checks.ts";
import { Settings } from "../settings.ts";
import { clientManager } from "./client-manager.fixture.ts";
import { rootSession } from "../server-check.ts";
import { opencode } from "../handles.ts";
import { collectReports } from "../../../test/support/check-report.ts";
import { run } from "../../../test/support/effect.ts";
import { readUnit, writeUnit } from "../../../test/support/typed-unit.ts";

const authorization = `Basic ${Buffer.from("opencode:fixture").toString("base64")}`;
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

/** A fake OpenCode answering `answers` by path. */
async function officeWith(answers: (folder: string) => Record<string, { readonly data: ReadonlyArray<unknown> } | { version: string }>) {
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => request.headers.get("authorization") === authorization
    ? Response.json(answers(`${dir}/.opencode/plugins/`)[new URL(request.url).pathname] ?? { data: [] })
    : new Response(null, { status: 401 }) });
  writeUnit(dir, { standard: { opencode: {
    server: { url: `http://127.0.0.1:${server.port}` },
  } } });

  return readUnit(dir);
}

async function rootReports(project: Awaited<ReturnType<typeof readUnit>>) {
  const { office, gather } = project;
  const { report, lines } = collectReports();
  const plugins = new Set(gather.entries(opencode.plugins).map(row => row.owner));
  const root = await run(rootSession(office.dir, report, plugins, { auth: { authorization }, opencode: server?.url.origin ?? "http://127.0.0.1:1" }));

  return { reports: lines(), root };
}

test("a plugin that failed to load, listed without an id, is named with its error, and fields check doesn't read are ignored", async () => {
  const project = await officeWith((folder) => ({
    "/api/agent": { data: [{ id: "build", name: "build", mode: "primary" }] },
    "/api/plugin": {
      data: [
        { id: "office", source: { type: "local", path: `${folder}office` }, features: { server: true }, state: { status: "active" } },
        { id: "opencode", source: { type: "local", path: `${folder}opencode` }, state: { status: "active" } },
        { source: { type: "local", path: `${folder}references` }, features: { server: true }, state: { status: "failed", error: "Plugin must export a default definition with an id and an effect or setup function.", ref: "err_1" } },
        { id: "later", source: { type: "package", target: "later@1", outdated: true }, features: { server: true, gui: true }, state: { status: "active" }, added: { anything: 1 } },
      ],
    },
  }));

  const { reports, root } = await rootReports(project);

  expect(reports).toEqual([
    "ok   root: agents: build",
    "FAIL root: plugins: references failed: Plugin must export a default definition with an id and an effect or setup function.",
  ]);
  expect(root?.plugins.map((plugin) => plugin.id)).toEqual(["office", "opencode", undefined, "later"]);
});

test("an answer check can't read is one line naming where it came from", async () => {
  const project = await officeWith(() => ({ "/api/agent": { data: [{ id: "build" }] }, "/api/skill": { data: [{ id: "a-skill" }] } }));
  const { reports, root } = await rootReports(project);

  expect(reports).toEqual(["ok   root: agents: build", `FAIL root: OpenCode: ${server?.url.origin ?? ""}/api/skill: answer.data[0].path: Missing key`]);
  expect(root).toBeUndefined();
});

test("MCP checks wait for pending connections and report each server", async () => {
  let polls = 0;
  const project = await officeWith(folder => ({
    "/api/agent": { data: [{ id: "build" }] },
    "/api/plugin": { data: ["office", "opencode", "references"].map(name => ({ id: name, source: { type: "local", path: folder + name }, state: { status: "active" } })) },
    get "/api/mcp"() {
      return { data: [
        { name: "notes", status: { status: ++polls === 1 ? "pending" : "connected" } },
        { name: "search", status: { status: "failed", error: "offline" } },
        { name: "calendar", status: { status: "needs_auth", error: "sign in" } },
        { name: "archive", status: { status: "disabled" } },
      ] };
    },
    "/api/info": { version: "1.2.3" },
  }));
  const { reports, root } = await rootReports(project);
  expect(polls).toBe(2);
  expect(root?.plugins).toHaveLength(3);
  expect(reports).toContain("ok   root: notes MCP: connected");
  expect(reports).toContain("WARN root: search MCP: failed offline");
  expect(reports).toContain("WARN root: calendar MCP: needs_auth sign in");
  expect(reports).toContain("ok   root: archive MCP: disabled");
});

test("a refused OpenCode request fails immediately", async () => {
  const project = await officeWith(() => ({}));
  await server?.stop(true);
  server = undefined;
  const { reports } = await rootReports(project);
  expect(reports.join("\n")).toContain("FAIL root: OpenCode:");
});

test("runtime checks read native credentials and report the version served at the configured address", async () => {
  const { office } = await officeWith(() => ({
    "/api/agent": { data: [{ id: "build" }] },
    "/api/info": { version: "1.2.3" },
  }));
  const state = join(rootDir, ".local/state/opencode");
  const service = join(state, "service-feature-x.json");
  const check = () => run(runtimeChecks({ office: officeInfo(office), entries: () => [], settings: Schema.decodeUnknownSync(Settings)({ server: { url: server?.url.origin } }), machineData: rootDir }).pipe(
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: { HOME: rootDir, XDG_STATE_HOME: "relative", OPENCODE_CHANNEL: "feature/x" } })),
  ));
  clientManager(rootDir, 123);
  const path = process.env.PATH;
  process.env.PATH = rootDir + ":" + path;
  try {
    expect(await check()).toContainEqual({ level: "failed", message: `root: OpenCode: cannot read OpenCode credentials from ${service}; run office up` });
    mkdirSync(state, { recursive: true });
    writeFileSync(service, JSON.stringify({ pid: 123, url: server?.url.origin, password: "fixture" }));
    expect(await check()).toContainEqual({ level: "passed", message: "OpenCode version: the host's server runs 1.2.3 (not pinned by office)" });
  } finally {
    process.env.PATH = path;
  }
});
