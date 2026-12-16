import { expect, test } from "bun:test";
import { cpSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Schema } from "effect";
import { save } from "../../workflows/plugin/store.ts";
import { execution } from "../../workflows/plugin/tracker.ts";
import { standardProgram, typedProject } from "../../../test/support/typed-project.ts";
import { declaration } from "../../../test/e2e/package-command.fixture.ts";

const event = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Union([
  Schema.Struct({ ready: Schema.Array(Schema.String) }),
  Schema.Struct({ owner: Schema.String, keys: Schema.Array(Schema.String) }),
])), { onExcessProperty: "error" });

const connection = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
  port: Schema.Int, token: Schema.NonEmptyString, office: Schema.String,
})));

test("compiled desktop serve authenticates package APIs with Office services and lets sync publish while serving", async () => {
  using f = await typedProject();
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port;
  await probe.stop(true);
  const url = `http://127.0.0.1:${port}`;
  const file = join(f.home, ".local/share/office/studio/data/desktop/connection.json");

  // Keep the server, credentials and command dispatch real; the native build cannot run in this fixture.
  cpSync(join(import.meta.dir, ".."), join(f.dir, "packages/local/desktop"), { recursive: true, filter: path => !path.endsWith("/test") && !path.endsWith("/build.ts") });
  f.write("packages/local/desktop/build.ts", `
    import { Effect } from "effect";
    export const build = () => Effect.void;
    export const open = () => Effect.die("unexpected Windows action");
    export const uninstall = open;
  `);
  f.write("packages/local/demo/index.ts", declaration("demo", `{
    commands: {
      "demo context": { summary: "Command context", result: inputs => Effect.succeed("applied" in inputs ? "applied" : "ordinary") },
      "demo lookup": { summary: "Look up a unit", result: ({ applied }) => Effect.as(applied.use(runningUnit, "api"), "found") },
    },
    setup: ctx => desktop.apis.add(ctx, {
      handle: ({ office, request, path }) => Effect.gen(function* () {
        if (path === "/fail") return yield* new PackageError({ message: "private detail" });
        const fs = yield* FileSystem.FileSystem;
        const config = yield* fs.exists(office.dir + "/office.ts");
        return Response.json({ config, path, query: new URL(request.url).search });
      }),
    }),
  }`, 'import { FileSystem } from "effect"; import { desktop } from "@office/core/desktop/handles"; import { runningUnit } from "@office/core/systemd/handles";', ["desktop"]));
  f.write("office.ts", standardProgram(`
    import { Desktop } from "./packages/local/desktop/declaration.ts";
    import { Workflows } from "@office/core/workflows";
    import { Knowledge } from "@office/core/knowledge";
    import Demo from "./packages/local/demo/index.ts";
  `, `yield* Desktop({ port: ${port} }); yield* Workflows(); yield* Knowledge(); yield* Demo();`));
  f.cli(0, "sync", "--packages");
  const endpoint = connection(readFileSync(file, "utf8"));
  expect(endpoint).toMatchObject({ port, office: "studio" });
  expect(statSync(file).mode & 0o777).toBe(0o600);
  const headers = { authorization: `Bearer ${endpoint.token}` };
  expect(f.cli(0, "demo", "context").trim()).toBe("ordinary");
  f.write("office.ts", 'throw Error("must not evaluate owner on service restart");');
  expect(f.cli(0, "applied", "command", "demo", "context").trim()).toBe("applied");
  expect(f.cli(1, "applied", "command", "demo", "absent")).toContain("Unknown applied package command: demo absent; run office sync");
  expect(f.cli(1, "applied", "command", "demo", "lookup")).toContain("Package demo has no user unit api");
  const delivered = join(f.dir, ".office/packages/desktop/serve.sh");
  const script = readFileSync(delivered);
  writeFileSync(delivered, "# drift");
  expect(f.cli(1, "applied", "command", "demo", "context")).toContain("package desktop: delivery missing or changed");
  writeFileSync(delivered, script);
  const modules = join(f.dir, "node_modules");
  const hidden = join(f.root, "hidden-modules");
  renameSync(modules, hidden);
  expect(f.cli(1, "applied", "command", "desktop", "serve")).toContain("run office install");
  renameSync(hidden, modules);
  mkdirSync(join(f.dir, "workflows"));
  const child = Bun.spawn(["/bin/bash", "serve.sh"], {
    cwd: join(f.dir, ".office/packages/desktop"), env: { ...f.env, DESKTOP_LAUNCHER: f.exe }, stderr: "pipe", stdout: "pipe",
  });

  try {
    const deadline = Date.now() + 5000;
    while (child.exitCode === null && Date.now() < deadline) {
      if (await fetch(`${url}/health`).catch(() => undefined)) {
        break;
      }
      await Bun.sleep(25);
    }
    if (child.exitCode !== null) {
      throw new Error(await child.stderr.text());
    }
    expect(await (await fetch(`${url}/health`)).json()).toMatchObject({ office: "studio", launcher: child.pid });
    expect((await fetch(`${url}/health`, { method: "POST" })).status).toBe(401);
    expect((await fetch(`${url}/api/demo`)).status).toBe(401);
    expect((await fetch(`${url}/api/demo`, { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
    expect((await fetch(`${url}/api/demo`, { headers: { ...headers, origin: "https://example.org" } })).status).toBe(403);
    expect((await fetch(`${url}/api/missing`, { headers })).status).toBe(404);
    const failed = await fetch(`${url}/api/demo/fail`, { headers });
    expect(failed.status).toBe(500);
    expect(await failed.json()).toEqual({ error: "Desktop API request failed" });
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const rejected = await fetch(`${url}/api/demo/items/1`, { method, headers });
      expect(rejected.status).toBe(405);
      expect(rejected.headers.get("allow")).toBe("GET");
    }
    const result = await fetch(`${url}/api/demo/items/1?q=yes`, { headers });
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ config: true, path: "/items/1", query: "?q=yes" });

    expect((await fetch(`${url}/events`)).status).toBe(401);
    expect((await fetch(`${url}/events`, { method: "POST", headers })).status).toBe(405);
    expect((await fetch(`${url}/events`, { headers: { ...headers, origin: "https://example.org" } })).status).toBe(403);
    const subscribe = async () => {
      const response = await fetch(`${url}/events`, { headers, signal: AbortSignal.timeout(6000) });
      expect(response.headers.get("content-type")).toContain("text/event-stream");
      const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "";
      const next = async () => {
        while (!buffer.includes("\n\n")) {
          const chunk = await reader.read();
          if (chunk.done) {
            throw new Error("event stream closed");
          }
          buffer += chunk.value;
        }
        const end = buffer.indexOf("\n\n");
        const data = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        return event(data.slice("data: ".length));
      };
      expect(await next()).toEqual({ ready: expect.arrayContaining(["office", "opencode", "cron", "knowledge", "workflows"]) });
      const workflowEvent = async () => {
        for (;;) {
          const change = await next();
          if ("owner" in change && change.owner === "workflows") {
            return change;
          }
        }
      };
      return { next: workflowEvent, close: () => reader.cancel() };
    };
    const first = await subscribe();
    const workflow = join(f.dir, "workflows/release");
    mkdirSync(join(workflow, "skill"), { recursive: true });
    writeFileSync(join(workflow, "skill/SKILL.md"), "---\nname: Release\n---\nprivate");
    const reset = { owner: "workflows", keys: [] };
    expect(await first.next()).toEqual({ owner: "workflows", keys: ["release"] });
    const second = await subscribe();
    const document = join(workflow, "config.json");
    for (let i = 0; i < 50; i++) {
      writeFileSync(document, JSON.stringify({ token: "private", i }));
    }
    const documents = { owner: "workflows", keys: ["release/documents"] };
    expect(await first.next()).toEqual(documents);
    expect(await second.next()).toEqual(documents);
    await first.close();
    mkdirSync(join(workflow, "runs"));
    expect(await second.next()).toEqual({ owner: "workflows", keys: ["release/runs"] });
    const name = "2026-01-01T00-00-00.000Z_test.json";
    const file = join(workflow, "runs", name);
    writeFileSync(file + ".tmp", "private");
    writeFileSync(join(workflow, "unrelated"), "private");
    const pending = second.next();
    expect(await Promise.race([pending, Bun.sleep(350).then(() => "idle")])).toBe("idle");
    const root = execution("ses_release", Date.UTC(2026, 0, 1));
    const record = {
      workflow: "release", runId: "test", root, executions: [root], requests: [], tools: [], compactions: [], gaps: new Set<string>(),
      revision: { workflowHash: null, configHash: null, gitCommit: null },
    };
    save(workflow, record);
    const run = { owner: "workflows", keys: [`release/runs/${name}`] };
    expect(await pending).toEqual(run);
    const api = `${url}/api/workflows/release`;
    expect(await (await fetch(`${api}?file=${name}`, { headers })).json()).toMatchObject({ runs: [{ status: "running" }] });
    root.status = "completed";
    root.end = root.start + 25;
    save(workflow, record);
    expect(await second.next()).toEqual(run);
    expect(await (await fetch(`${api}/runs/test?file=${name}`, { headers })).json()).toMatchObject({ status: "completed", durationMs: 25 });
    rmSync(file);
    expect(await second.next()).toEqual(run);
    rmSync(join(f.dir, "workflows"), { recursive: true });
    expect(await second.next()).toEqual(reset);
    await second.close();
    const reconnected = await subscribe();
    mkdirSync(join(workflow, "skill"), { recursive: true });
    expect(await reconnected.next()).toEqual(reset);
    writeFileSync(join(workflow, "journal.md"), "private");
    expect(await reconnected.next()).toEqual(documents);
    await reconnected.close();

    f.write("office.ts", standardProgram());
    f.cli(0, "sync", "--packages");
    expect(child.exitCode).toBeNull();
  } finally {
    child.kill();
    await child.exited;
  }
}, 30_000);
