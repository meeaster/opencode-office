import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { serviceStates } from "../../../../src/commands/check/services.ts";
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
async function officeWith(answers: (folder: string) => Record<string, { readonly data: ReadonlyArray<unknown> } | { version: string }>) {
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
  const root = await run(rootSession(office, report, { loaded }, { auth: { authorization: "Basic x" }, opencode: office.opencode?.url ?? "" }));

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

test("an answer check can't read is one line naming where it came from", async () => {
  const project = await officeWith(() => ({ "/api/agent": { data: [{ id: "build" }] }, "/api/skill": { data: [{ id: "a-skill" }] } }));
  const { reports, root } = await rootReports(project);

  expect(reports).toEqual(["ok   root: agents: build", `FAIL root: OpenCode: ${project.office.opencode?.url ?? ""}/api/skill: answer.data[0].path: Missing key`]);
  expect(root).toBeUndefined();
});

async function runtimeReports(project: Awaited<ReturnType<typeof readUnit>>, rows: string) {
  const { office, gather } = project;
  const { report, lines } = collectReports();
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(dir, "compose.yaml"), "services: {}\n");
  writeFileSync(join(bin, "docker"), `#!/bin/sh
case "$*" in
  *"config --format json"*) echo '{"services":{"cache":{"image":"cache@sha256:new"},"web":{},"init":{},"debug":{"profiles":["debug"]}}}' ;;
  *"ps --all"*) printf '%s' '${rows}' ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path ?? ""}`;
  try {
    const root = await run(runtime(office, report, await run(context(office, gather, project)), { states: serviceStates(office), lookup: await run(officeToolLookup(office)) }));
    return { root, reports: lines() };
  } finally {
    if (path === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = path;
    }
  }
}

test("with all containers stopped the host is still checked, including the MCP servers it reports", async () => {
  let polls = 0;
  const project = await officeWith(folder => ({
    "/api/agent": { data: [{ id: "build" }] },
    "/api/plugin": { data: ["office", "opencode", "references", "plugprobe"].map(name => ({ id: name, source: { type: "local", path: folder + name }, state: { status: "active" } })) },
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
  const { reports, root } = await runtimeReports(project, "");
  expect(polls).toBe(2);
  expect(root?.plugins).toHaveLength(4);
  expect(reports).toContain("FAIL containers: none running; not running: cache, web, init; run office up");
  expect(reports).toContain("ok   root: notes MCP: connected");
  expect(reports).toContain("WARN root: search MCP: failed offline");
  expect(reports).toContain("WARN root: calendar MCP: needs_auth sign in");
  expect(reports).toContain("ok   root: archive MCP: disabled");
  expect(reports).toContain("ok   OpenCode version: the host's server runs 1.2.3 (not pinned by office)");
});

test("without a host server, check compares running services and pinned images with Compose", async () => {
  writeUnit(dir);
  const { reports, root } = await runtimeReports(await readUnit(dir), "cache\trunning\t0\tsha256:old\ninit\texited\t0\tbusybox");
  expect(root).toBeUndefined();
  expect(reports).toContain("FAIL containers: running: cache; not running: web; run office up");
  expect(reports).toContain("FAIL running versions: cache runs an older build of cache; run office up");
  expect(reports.some(line => line.includes("OpenCode"))).toBe(false);
});

test("check fails a nonzero init exit while ignoring inactive profiles", async () => {
  writeUnit(dir);
  const { reports } = await runtimeReports(await readUnit(dir), "cache\trunning\t0\tcache@sha256:new\nweb\trunning\t0\tweb\ninit\texited\t1\tbusybox");
  expect(reports).toContain("FAIL containers: running: cache, web; not running: init; run office up");
});

test("a refused OpenCode request fails immediately", async () => {
  const project = await officeWith(() => ({}));
  await server?.stop(true);
  server = undefined;
  const { reports } = await rootReports(project);
  expect(reports.join("\n")).toContain("FAIL root: OpenCode:");
});
