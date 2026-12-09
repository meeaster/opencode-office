import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { runtime } from "../../../../src/commands/check/runtime.ts";
import { context } from "../../../../src/commands/check/context.ts";
import { officeToolLookup } from "../../../../src/commands/check/host.ts";
import { gatherPackages } from "../../../../src/gather.ts";
import { rootSession } from "../../../../src/commands/check/server.ts";
import { withPluginPlan } from "../../../../src/features/opencode/delivery.ts";
import { collectReports } from "../../../support/check-report.ts";
import { run } from "../../../support/effect.ts";
import { readOffice } from "../../../support/office.ts";

let dir: string;
let server: ReturnType<typeof Bun.serve> | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "office-check-server-"));
});

afterEach(async () => {
  await server?.stop(true);
  server = undefined;
  rmSync(dir, { recursive: true, force: true });
});

/** An office with the plugins: clone plugprobe linked into the root's plugin folder, and a fake OpenCode answering `answers` by path. */
async function officeWith(answers: (folder: string) => Record<string, { readonly data: ReadonlyArray<unknown> }>) {
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => Response.json(answers(`${dir}/.opencode/plugins/`)[new URL(request.url).pathname] ?? { data: [] }) });
  writeFileSync(join(dir, "office.yaml"), `name: t\nopencode: { url: http://127.0.0.1:${server.port} }\nstate: ./state\nplugins:\n  - name: plugprobe\n    repo: file:///nowhere/plug.git\n    ref: main\n`);
  mkdirSync(join(dir, ".office/plugins/plugprobe/.git"), { recursive: true });
  mkdirSync(join(dir, ".opencode/plugins"), { recursive: true });
  symlinkSync("../../.office/plugins/plugprobe", join(dir, ".opencode/plugins/plugprobe"));

  return readOffice(dir);
}

async function rootReports(office: Awaited<ReturnType<typeof readOffice>>) {
  const { report, lines } = collectReports();
  const loaded = await run(withPluginPlan(office, { selected: new Set(), installed: [], problems: [], unread: new Set(), invalidSettings: [], definitions: new Map() }, new Map()));
  const root = await run(rootSession(office, report, { loaded }, { auth: { authorization: "Basic x" }, opencode: office.opencode?.url ?? "", hasToken: false }));

  return { reports: lines(), root };
}

test("a plugin that failed to load, listed without an id, is named with its error, and fields check doesn't read are ignored", async () => {
  const office = await officeWith((folder) => ({
    "/api/agent": { data: [{ id: "build", name: "build", mode: "primary" }] },
    "/api/plugin": {
      data: [
        { id: "office", source: { type: "local", path: `${folder}office` }, features: { server: true }, state: { status: "active" } },
        { source: { type: "local", path: `${folder}plugprobe` }, features: { server: true }, state: { status: "failed", error: "Plugin must export a default definition with an id and an effect or setup function.", ref: "err_1" } },
        { id: "later", source: { type: "package", target: "later@1", outdated: true }, features: { server: true, gui: true }, state: { status: "active" }, added: { anything: 1 } },
      ],
    },
  }));

  const { reports, root } = await rootReports(office);

  expect(reports).toEqual([
    "ok   root: agents: build",
    "FAIL root: plugins: plugprobe failed: Plugin must export a default definition with an id and an effect or setup function.",
    `ok   root: office-executor MCP: no token yet: office setup saves one in ${join(dir, "state/office-executor.env")}`,
  ]);
  expect(root?.plugins.map((plugin) => plugin.id)).toEqual(["office", undefined, "later"]);
});

test("an answer check can't read is one line naming where it came from", async () => {
  const office = await officeWith(() => ({ "/api/agent": { data: [{ id: "build" }] }, "/api/skill": { data: [{ id: "a-skill" }] } }));
  const { reports, root } = await rootReports(office);

  expect(reports).toEqual(["ok   root: agents: build", `FAIL root: OpenCode: ${office.opencode?.url ?? ""}/api/skill: answer.data[0].path: Missing key`]);
  expect(root).toBeUndefined();
});

test("without a server, check still reports containers and Executor without probing OpenCode", async () => {
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => new URL(request.url).pathname === "/health" ? new Response("ok") : new Response("unexpected", { status: 404 }) });
  writeFileSync(join(dir, "office.yaml"), "name: t\nstate: ./state\n");
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "docker"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const path = process.env.PATH;
  const port = process.env.EXECUTOR_PORT;
  process.env.PATH = `${bin}:${path ?? ""}`;
  process.env.EXECUTOR_PORT = String(server.port);
  try {
    const office = await readOffice(dir);
    const { report, reports } = collectReports();
    const gathered = await run(gatherPackages(office));
    const result = await run(runtime(office, report, await run(context(office, gathered)), { running: Effect.succeed(["executor"]), lookup: await run(officeToolLookup(office)) }));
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
