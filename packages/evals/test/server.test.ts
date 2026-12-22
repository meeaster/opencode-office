import { protect } from "../src/adapters/redaction.ts";
import { sha256, packetDigest } from "../src/core/identity.ts";
import { Database } from "bun:sqlite";
import { cachedUsage } from "../src/adapters/room.ts";
import { snapshot } from "../src/adapters/session-db.ts";
import { answerKeyVersion, promptVersion } from "../src/core/blind.ts";
import { eventChannel } from "../src/adapters/events.ts";
import { afterEach, expect, test } from "bun:test";
import { readFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { evalTemp } from "../src/adapters/lifecycle.ts";
import { homedir, userInfo, tmpdir } from "node:os";
import { join } from "node:path";
import { startEvalServer } from "../src/adapters/server.ts";
import { atomic, startJob, listJobs, store } from "../src/adapters/store.ts";
import { createEvalApi } from "../src/core/web-api.ts";
import { trialKey } from "../src/core/matrix.ts";
import { summarizeSessionTree } from "../src/core/metrics.ts";
import { object, id, parseCase, parseVariant } from "../src/core/parse.ts";

const roots: Array<string> = [];
function fixture() {
  const officeDir = mkdtempSync(join(tmpdir(), "eval-serve-"));
  roots.push(officeDir);
  return officeDir;
}
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function seed(office: string, run: string, evalId: string, reason = "ok") {
  const s = store(join(office, "evals"), id(run));
  const task = parseCase({ id: "one", prompt: "hello" });
  const variant = parseVariant({
    id: "sample",
    model: "openai/gpt-6.2-sol#high",
    environment: { kind: "personal" },
  });
  s.create({
    questions: [],
    cells: [1, 2].map((rep) => ({ caseId: task.id, variantId: variant.id, rep })),
    eval: id(evalId),
    cases: [task],
    variants: [variant],
    reps: 2,
    timeout: 5,
  });
  const cell = { caseId: task.id, variantId: variant.id, rep: 1 };
  s.saveTrial(
    {
      ...cell,
      outcome: {
        status: "completed",
        wallMs: 20,
        outputPath: s.artifact(trialKey(cell), "output", "Review text: " + reason),
        sessionId: "s",
        metrics: summarizeSessionTree([], {}),
      },
    },
    [{ trialKey: trialKey(cell), id: id("check"), status: "passed", wallMs: 1, output: reason }],
  );
  for (const [panel, score] of [
    ["first", 8],
    ["second", 3],
  ] as const) {
    s.saveGrade({
      status: "completed" as const,
      draw: 1,
      promptVersion: promptVersion(undefined),
      answerKeyVersion: answerKeyVersion(undefined),
      sessionId: null,
      wallMs: null,
      metrics: null,
      missingReason: "Not recorded",
      panel: id(panel),
      judge: { id: id("judge"), model: `other/${panel}#medium` },
      seed: 1,
      processRef: sha256(""),
      packetDigest: packetDigest(task, {}, new Map(), {
        processRef: sha256(""),
        promptVersion: promptVersion(task.rubric),
        answerKeyVersion: answerKeyVersion(task.expect),
      }),
      unblind: {},
      scores: [
        {
          defects: [{ id: id("bug"), found: true }],
          falseAlarms: [{ severity: "important", text: "Not a bug" }],
          voteId: crypto.randomUUID(),
          trialKey: trialKey(cell),
          score,
          reason,
        },
      ],
    });
  }
}

const fail = (): never => {
  throw Error("private file");
};

test("pure handler rejects malformed IDs, unknown selections and writes before reading records", async () => {
  const handler = createEvalApi(
    {
      listRuns: () => [id("demo")],
      loadRun: fail,
      loadAllRuns: fail,
    },
    "/evals/",
  );
  for (const [path, status] of [
    ["/api/runs", 404],
    ["/evals2/api/health", 404],
    ["/evals/api/unknown", 404],
    ["/evals/api/runs/missing", 404],
    ["/evals/api/runs/%2e%2e%2Ffile", 400],
    ["/evals/api/runs/%zz", 400],
    ["/evals/api/runs/demo?panel=../file", 400],
    ["/evals/api/audit?runs=demo,demo", 400],
    ["/evals/api/audit?runs=missing", 404],
    ["/evals/api/audit?eval=a&eval=b", 400],
    ["/evals/api/runs/demo", 500],
  ] as const) {
    const response = await handler(new Request(`http://localhost${path}`));
    expect(response.status).toBe(status);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toMatchObject({ error: expect.any(String) });
  }
  const post = await handler(new Request("http://localhost/evals/api/health", { method: "POST" }));
  expect(post.status).toBe(405);
});

test("loopback API derives summaries, filtered reports and audits from live run snapshots", async () => {
  const officeDir = fixture();
  const server = startEvalServer({ officeDir, port: 0 });
  const get = (path: string) => fetch(new URL(path, server.url));
  try {
    expect(await (await get("/api/health")).json()).toEqual({ ok: true, runsCount: 0 });
    expect(await (await get("/")).text()).toContain("./api/health");
    seed(officeDir, "9-earlier", "old");
    seed(officeDir, "10-later", "demo");
    const health = await get("/api/health");
    expect(health.headers.get("cache-control")).toBe("no-store");
    expect(await health.json()).toEqual({ ok: true, runsCount: 2 });
    expect(await (await get("/api/runs")).json()).toMatchObject([
      {
        runId: "10-later",
        eval: "demo",
        createdAt: 10,
        cases: ["one"],
        variants: ["sample"],
        panels: ["first", "second"],
        completedTrials: 1,
        totalTrials: 2,
      },
      { runId: "9-earlier" },
    ]);
    expect(await (await get("/api/runs/10-later")).json()).toMatchObject({
      availablePanels: ["first", "second"],
      selectedPanel: null,
      panels: ["first", "second"],
      summary: { coveredCells: 1, totalCells: 1, cost: { partial: true } },
      cases: [{ scores: [{ variant: "sample", meanScore: 5.5 }] }],
      variants: [{ meanScore: 5.5, scoresByPanel: [{ panel: "first" }, { panel: "second" }] }],
    });
    expect(await (await get("/api/runs/10-later?panel=first")).json()).toMatchObject({
      availablePanels: ["first", "second"],
      selectedPanel: "first",
      panels: ["first"],
      variants: [
        {
          meanScore: 8,
          displayName: "Sol 6.2 · high",
          scoresByPanel: [{ judges: [{ displayName: "First · medium" }] }],
        },
      ],
    });
    expect((await get("/api/runs/10-later?panel=unknown")).status).toBe(404);
    expect(await (await get("/api/audit")).json()).toMatchObject({ ops: { trials: 2 } });
    expect(await (await get("/api/audit?eval=demo&runs=9-earlier,10-later")).json()).toMatchObject({
      runIds: ["10-later"],
      ops: { trials: 1 },
    });
    expect(await (await get("/api/audit?eval=demo&runs=9-earlier")).json()).toMatchObject({
      runIds: [],
    });
    expect(await (await get("/api/models")).json()).toEqual({ models: [], rows: [] });
  } finally {
    await server.stop(true);
  }
});

test("prefixed static server negotiates WASM gzip and confines files and sidecars to webDir", async () => {
  const officeDir = fixture(),
    webDir = join(officeDir, "public");
  mkdirSync(webDir);
  seed(officeDir, "1-run", "demo");
  writeFileSync(join(officeDir, "private"), "private");
  symlinkSync(join(officeDir, "private"), join(webDir, "escape"));
  writeFileSync(join(webDir, "index.html"), "index");
  const payload = new Uint8Array(16_384).fill(42);
  writeFileSync(join(webDir, "app.wasm"), payload);
  const server = startEvalServer({ officeDir, webDir, port: 0, basePath: "/evals/" });
  const get = (path: string, encoding = "identity") =>
    fetch(new URL(path, server.url), {
      headers: { "Accept-Encoding": encoding },
      decompress: false,
      redirect: "manual",
    });
  try {
    expect((await get("/evals")).headers.get("location")).toBe("/evals/");
    expect((await get("/api/runs")).status).toBe(404);
    expect(await (await get("/evals/api/runs")).json()).toMatchObject([{ runId: "1-run" }]);
    const index = await get("/evals/");
    expect(index.headers.get("cache-control")).toBe("no-cache");
    expect(await index.text()).toBe("index");
    const plain = await get("/evals/app.wasm", "br, gzip;q=0");
    expect(plain.headers.get("content-encoding")).toBeNull();
    expect(await plain.bytes()).toEqual(payload);
    for (const filename of ["escape", "..%2fprivate", "%2E%2E%5Cprivate", "%00", "missing"]) {
      const response = await get(`/evals/${filename}`);
      expect([400, 404]).toContain(response.status);
      expect(await response.text()).not.toContain("private");
    }
    expect(plain.headers.get("cache-control")).toBe("no-cache");
    expect(plain.headers.get("etag")).toBeTruthy();
    const folder = "assets/" + "a".repeat(64);
    mkdirSync(join(webDir, folder), { recursive: true });
    writeFileSync(join(webDir, folder, "app.wasm"), payload);
    const sidecar = join(webDir, folder, "app.wasm.gz");
    symlinkSync(join(officeDir, "private"), sidecar);
    const zipped = await get(`/evals/${folder}/app.wasm`, "br, gzip");
    expect(zipped.headers.get("content-type")).toBe("application/wasm");
    expect(zipped.headers.get("content-encoding")).toBe("gzip");
    expect(zipped.headers.get("vary")).toBe("Accept-Encoding");
    expect(zipped.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    const bytes = await zipped.bytes();
    expect(bytes.length).toBeLessThan(payload.length);
    expect(Bun.gunzipSync(new Uint8Array(bytes))).toEqual(payload);
    rmSync(sidecar);
    const encoded = Bun.gzipSync(payload, { level: 0 });
    writeFileSync(sidecar, encoded);
    expect(await (await get(`/evals/${folder}/app.wasm`, "gzip")).bytes()).toEqual(encoded);
    for (const [ext, type] of [
      ["js", "application/javascript"],
      ["css", "text/css"],
      ["json", "application/json"],
      ["woff2", "font/woff2"],
    ]) {
      writeFileSync(join(webDir, `file.${ext}`), "test");
      expect((await get(`/evals/file.${ext}`)).headers.get("content-type")).toBe(type);
    }
  } finally {
    await server.stop(true);
  }
});

test("serve CLI honors environment defaults and gives explicit flags precedence", async () => {
  const office = fixture();
  const webDir = join(office, "site");
  mkdirSync(webDir);
  writeFileSync(join(webDir, "index.html"), "served by CLI");
  for (const explicit of [false, true]) {
    const child = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "--config=/dev/null",
        join(import.meta.dir, "../src/cli.ts"),
        "serve",
        "--base-path",
        "/evals",
        ...(explicit ? ["--web-dir", webDir, "--port", "0"] : []),
      ],
      {
        cwd: office,
        env: {
          HOME: office,
          OFFICE_DIR: office,
          OFFICE_EVALS_WEB_DIR: explicit ? "missing" : webDir,
          OFFICE_EVALS_PORT: explicit ? "invalid" : "0",
          // A retired setting that an older service definition can still pass.
          OFFICE_EVALS_DIAGNOSTIC: explicit ? "not JSON" : '{"officeDir":"/missing"}',
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    try {
      const { value } = await child.stdout.getReader().read();
      const output = new TextDecoder().decode(value);
      const url = new URL(output.trim().split(" ").at(-1) ?? "");
      expect(url.hostname).toBe("127.0.0.1");
      expect(url.pathname).toStartWith("/evals");
      expect(await (await fetch(url)).text()).toBe("served by CLI");
    } finally {
      child.kill();
      await child.exited;
    }
  }
});

test("publish changes the whole asset graph, revalidates HTML and pushes versions under a base path", async () => {
  const officeDir = fixture(),
    webDir = join(officeDir, "public"),
    bundle = join(officeDir, "bundle");
  mkdirSync(join(bundle, "snippets"), { recursive: true });
  const web = join(import.meta.dir, "../web");
  writeFileSync(join(bundle, "index.html"), readFileSync(join(web, "index.html")));
  writeFileSync(join(bundle, "app.js"), "import './snippets/bridge.js'");
  writeFileSync(join(bundle, "app_bg.wasm"), "fixture");
  function publish(value: string) {
    writeFileSync(join(bundle, "snippets/bridge.js"), value);
    const p = Bun.spawnSync(["bash", join(web, "publish.sh"), bundle, webDir]);
    expect(p.exitCode).toBe(0);
    const { buildId } = object(JSON.parse(readFileSync(join(webDir, "build.json"), "utf8")));
    if (typeof buildId !== "string") {
      throw Error("Missing build ID");
    }
    return { buildId };
  }
  const first = publish("first");
  expect(first.buildId).toMatch(/^[0-9a-f]{64}$/);
  expect(publish("first")).toEqual(first);
  seed(officeDir, "1-run", "demo");
  const server = startEvalServer({ officeDir, webDir, port: 0, basePath: "/evals" });
  const get = (path: string, headers?: Record<string, string>) =>
    fetch(new URL(`/evals/${path}`, server.url), { headers, signal: AbortSignal.timeout(3000) });
  try {
    const index = await get("");
    const html = await index.text();
    const tag = index.headers.get("etag") ?? "";
    expect(tag).toBeTruthy();
    expect((await get("", { "If-None-Match": tag })).status).toBe(304);
    for (const ext of ["js", "wasm"]) {
      const path = `assets/${first.buildId}/app.${first.buildId}.${ext}`;
      expect(html).toContain(`./${path}`);
      expect((await get(path)).headers.get("cache-control")).toBe(
        "public, max-age=31536000, immutable",
      );
      expect((await get(`${path}.gz`)).status).toBe(200);
    }
    const response = await get("api/events");
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(response.headers.get("cache-control")).toBe("no-store");
    const reader = response.body!.getReader();
    const next = async () => new TextDecoder().decode((await reader.read()).value);
    expect(await next()).toBe(`event: version\ndata: ${JSON.stringify(first)}\n\n`);
    const version = await get("api/version");
    expect(version.headers.get("cache-control")).toBe("no-store");
    expect(await version.json()).toEqual(first);
    const second = publish("second");
    expect(second).not.toEqual(first);
    expect(await next()).toBe(`event: version\ndata: ${JSON.stringify(second)}\n\n`);
    expect(await (await get("api/version")).json()).toEqual(second);
    const fresh = await get("", { "If-None-Match": tag });
    expect(fresh.status).toBe(200);
    expect(await fresh.text()).toContain(second.buildId);
    writeFileSync(join(officeDir, "evals/runs/1-run/run.json"), "{}");
    expect(await next()).toContain("event: runs\n");
    for (const [file, event] of [
      ["definitions/demo/eval.yaml", "evals"],
      ["questions/demo.md", "questions"],
      ["runs/1-run/attempts/first.json", "runs"],
    ]) {
      atomic(join(officeDir, "evals", file), "{}");
      expect(await next()).toContain(`event: ${event}\n`);
    }
    await reader.cancel();
  } finally {
    await server.stop(true);
  }
});

test("event streams send heartbeat comments and release disconnected subscribers", async () => {
  const dir = fixture();
  const channel = eventChannel(dir, join(dir, "missing"), () => "a", 30);
  const readers = Array.from({ length: 40 }, () => channel.connect().body!.getReader());
  expect(channel.size()).toBe(40);
  try {
    await Promise.all(readers.map((r) => r.read()));
    expect(new TextDecoder().decode((await readers[0].read()).value)).toBe(": heartbeat\n\n");
  } finally {
    await Promise.all(readers.map((r) => r.cancel()));
  }
  expect(channel.size()).toBe(0);
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => channel.connect() });
  try {
    for (let i = 0; i < 20; i++) {
      const abort = new AbortController();
      const response = await fetch(server.url, { signal: abort.signal });
      await response.body!.getReader().read();
      abort.abort();
    }
    await Bun.sleep(100);
    expect(channel.size()).toBe(0);
  } finally {
    await server.stop(true);
  }
});

test("new run and job directories notify an already connected viewer", async () => {
  const officeDir = fixture(),
    root = join(officeDir, "evals");
  const server = startEvalServer({ officeDir, port: 0 });
  const get = (name: string) =>
    fetch(new URL("/api/" + name, server.url), { signal: AbortSignal.timeout(3000) });
  try {
    const stream = await get("events");
    const reader = stream.body!.getReader();
    const next = async () => new TextDecoder().decode((await reader.read()).value);
    expect(await next()).toContain("event: version");
    expect(await (await get("jobs")).json()).toEqual({ running: [], recent: [] });
    seed(officeDir, "first", "eval");
    expect(await next()).toContain("event: runs");
    const job = startJob(root, "run");
    try {
      job.schedule(
        [10, 20].map((n) => ({
          case: id("one"),
          model: "openai/gpt-6.2-sol#high",
          role: "review",
          basis: "same-case",
          finish: { p10S: n / 2, p50S: n, p90S: 2 * n },
          stage: 0,
          workers: 1,
        })),
        { byKind: { judge: 16, review: 1 }, byProvider: { openai: 16 } },
      );
      job.backoff({ at: Date.now(), reason: "rate_limit", provider: "openai", limit: 8 });
      const complete = job.start({
        case: id("one"),
        variant: id("sample"),
        model: "openai/gpt-6.2-sol#high",
      });
      expect(await (await get("jobs")).json()).toMatchObject({
        running: [
          {
            backoffs: [{ providerDisplayName: "ChatGPT" }],
            limits: {
              byKind: { review: { configured: 1, current: 1, running: 1 } },
              byProvider: {
                openai: { displayName: "ChatGPT", configured: 16, current: 8, running: 1 },
              },
            },
          },
        ],
      });
      expect(listJobs(root).running[0].cells.running[0]).toMatchObject({
        basis: "same-case",
        duration: { p50S: 10 },
      });
      expect(listJobs(root).running[0].finish?.p50S).toBeGreaterThanOrEqual(30);
      complete("failed");
      expect(listJobs(root).running[0].finish?.p50S).toBeLessThan(25);
      job.start({ case: id("one"), variant: id("sample"), model: "openai/gpt-6.2-sol#high" });
      job.start({ case: id("one"), judge: id("j"), model: "opencode-go/glm-5.4#max" });
      expect(await next()).toContain("event: jobs");
      expect(await (await get("jobs")).json()).toMatchObject({
        running: [
          {
            kind: "run",
            state: "running",
            cells: { running: [{ displayName: "Sol 6.2 · high" }] },
            votes: { running: [{ displayName: "GLM 5.4 · max" }] },
          },
        ],
        recent: [],
      });
    } finally {
      job.end("completed");
    }
    expect(await next()).toContain("event: jobs");
    expect(await (await get("jobs")).json()).toMatchObject({
      running: [],
      recent: [{ state: "completed" }],
    });
    atomic(join(root, "runs/.room", job.jobId + ".json"), "{}");
    expect(await next()).toContain("event: room");
    await reader.cancel();
  } finally {
    await server.stop(true);
  }
});

test("a crashed job is marked lost only after the grace period; reading doesn't finalize it", async () => {
  const root = fixture();
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "--config=/dev/null",
      "-e",
      `import {startJob} from ${JSON.stringify(join(import.meta.dir, "../src/adapters/store.ts"))};startJob(${JSON.stringify(root)},"grade");console.log("ready")`,
    ],
    { cwd: root, stdout: "pipe" },
  );
  try {
    await child.stdout.getReader().read();
    const [job] = listJobs(root).running;
    expect(job.pid).toBe(child.pid);
    expect(listJobs(root, job.heartbeatAt + 61_000).running).toHaveLength(1);
    child.kill("SIGKILL");
    await child.exited;
    expect(listJobs(root, job.heartbeatAt + 60_001).recent).toMatchObject([
      { state: "failed", reason: "worker_lost", endedAt: null, elapsedS: null },
    ]);
    expect(listJobs(root, job.heartbeatAt + 60_000).running).toEqual([
      { ...job, elapsedS: (job.heartbeatAt + 60_000 - job.startedAt) / 1000 },
    ]);
  } finally {
    if (child.exitCode === null) {
      child.kill();
    }
    await child.exited;
  }
});

test("experiment details link default panel, answer key, setup coverage and history", async () => {
  const officeDir = fixture(),
    base = join(officeDir, "evals");
  seed(officeDir, "first", "demo");
  atomic(
    join(base, "definitions/demo/eval.yaml"),
    "title: Demo\ndefaultJudgePanel: jury\nprocess: [Check, Review]",
  );
  atomic(
    join(base, "definitions/demo/cases/one.yaml"),
    "id: one\nprompt: hello\nexpect: {kind: clean}",
  );
  atomic(join(base, "panels/jury.yaml"), "id: jury\njudges: [{id: j, model: test/j}]");
  const server = startEvalServer({ officeDir, port: 0 });
  const get = (suffix: string) => fetch(new URL("/api/evals" + suffix, server.url));
  try {
    expect(await (await get("")).json()).toMatchObject([
      {
        id: "demo",
        caseCount: 1,
        setupCount: 1,
        runCount: 1,
        cleanCount: 1,
        totalCells: 1,
        coveredCells: 1,
        latestRunId: "first",
        cost: { partial: true },
      },
    ]);

    expect(await (await get("/demo")).json()).toMatchObject({
      defaultJudgePanel: "jury",
      process: ["Check", "Review"],
      cases: [
        {
          kind: "clean",
          expect: { kind: "clean", provisional: false },
          answerKeyVersion: answerKeyVersion({ kind: "clean" }),
        },
      ],
      coverage: [{ caseId: "one", variantId: "sample", completed: 1 }],
      runs: [{ eval: "demo", runId: "first" }],
    });
    const missing = await get("/unknown");
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "Experiment not found" });
    atomic(
      join(base, "definitions/demo/cases/one.yaml"),
      "id: one\nprompt: changed\nworkspace: [{repo: missing, ref: HEAD}]",
    );
    for (const path of ["runs", "runs/first", "evals", "evals/demo"]) {
      expect((await fetch(new URL("/api/" + path, server.url))).status).toBe(200);
    }

    expect(await (await get("/demo")).json()).toMatchObject({ cases: [{ prompt: "hello" }] });
  } finally {
    await server.stop(true);
  }
});

test("WAL snapshots isolate live tools, post-compaction context and retained child usage", async () => {
  const officeDir = fixture(),
    root = join(officeDir, "evals"),
    path = join(officeDir, "wal.db");
  expect(snapshot(path, "ses_a", "running", 1)).toBeUndefined();
  const db = new Database(path);
  const server = startEvalServer({ officeDir, port: 0 }),
    job = startJob(root, "run");
  try {
    db.exec(`PRAGMA journal_mode=WAL;
 CREATE TABLE session_v2(id,parent_id,time_busy,time_idle,revert);
 CREATE TABLE session_message(id,session_id,type,data,seq);
 CREATE TABLE session_part(message_id,type,data);
 INSERT INTO session_v2 VALUES('ses_a',NULL,1,NULL,NULL),('ses_b','ses_a',2,NULL,NULL);
 INSERT INTO session_message VALUES('a','ses_a','assistant','{"cost":1}',1),('b','ses_a','compaction','{"status":"completed"}',2);
 INSERT INTO session_part VALUES('c','tool','{"state":{"status":"running","input":"private"},"name":"read","time":{"created":15,"ran":20}}'),
 ('c','tool','{"state":{"status":"error","error":"private"},"name":"grep","time":{"created":5,"completed":11}}'),
 ('d','tool','{"state":{"status":"completed","content":"private"},"name":"write","time":{"ran":7,"completed":9}}');`);
    const row = JSON.stringify({
      model: { providerID: "p", id: "m", variant: "high" },
      tokens: { input: 10, output: 4, reasoning: 1, cache: { read: 2, write: 3 } },
      cost: 2,
    });
    db.run(
      "INSERT INTO session_message VALUES('c','ses_a','assistant',?,3),('d','ses_b','assistant',?,1)",
      [row, row],
    );
    db.exec("BEGIN IMMEDIATE;DELETE FROM session_part");
    const live = snapshot(path, "ses_a", "running", 2, { "p/m": { context: 80 } })!;
    expect(live.metrics.reportedCost).toBe(5);
    const stopped = snapshot(
      path,
      "ses_a",
      "timed_out",
      2,
      { "p/m": { context: 80 } },
      { model: "p/other", limit: 800 },
    )!;
    expect(stopped.sessions[0]).toMatchObject({
      metrics: { partial: true },
      context: { limit: 80 },
    });
    const finish = job.start({ case: id("one"), variant: id("v"), model: "p/m#high" });
    finish.observe(live);
    const get = async () =>
      await (await fetch(new URL("/api/jobs/" + job.jobId + "/sessions/ses_a", server.url))).json();
    expect(await get()).toMatchObject({
      startedAt: expect.any(Number),
      endedAt: null,
      wallMs: expect.any(Number),
      context: { percent: 25 },
      steps: 2,
      currentTool: "read",
      tools: [
        { name: "grep", status: "error", startedAt: 5, endedAt: 11, durationMs: 6, error: true },
        {
          name: "read",
          status: "running",
          startedAt: 20,
          endedAt: null,
          durationMs: null,
          error: false,
        },
      ],
      metrics: { toolCalls: 1, errors: 1, reportedCost: 3 },
      subagents: { running: 1, total: 1 },
      children: [
        {
          model: "p/m#high",
          metrics: { reportedCost: 2 },
          tools: [{ name: "write", durationMs: 2 }],
        },
      ],
    });
    expect(JSON.stringify(listJobs(root))).not.toContain("private");
    expect(await (await fetch(new URL("/api/jobs", server.url))).text()).not.toContain('"tools":');
    db.exec(
      `ROLLBACK;UPDATE session_part SET data=json_set(data,'$.time.completed',25,'$.state.status','completed','$.state.content','private') WHERE json_extract(data,'$.name')='read';UPDATE session_v2 SET time_idle=5;INSERT INTO session_message VALUES('e','ses_a','compaction','{"status":"completed"}',4)`,
    );
    const final = snapshot(path, "ses_a", "completed", 2, {})!;
    db.run("UPDATE session_message SET data='{' WHERE id='c'");
    expect(snapshot(path, "ses_a", "running", 2, {})).toBeUndefined();
    expect(JSON.stringify(final)).not.toContain("private");
    finish.observe(final);
    finish("completed", live.metrics);
    job.end("completed");
    const stored = listJobs(root).recent[0].sessions.find((s) => s.sessionId === "ses_a")!;
    expect(stored).not.toHaveProperty("wallMs");
    const timing = {
      startedAt: stored.startedAt,
      endedAt: stored.endedAt,
      wallMs: stored.endedAt! - stored.startedAt!,
    };
    expect(await (await fetch(new URL("/api/jobs", server.url))).json()).toMatchObject({
      recent: [{ sessions: [timing, { startedAt: 2, endedAt: 5, wallMs: 3 }] }],
    });
    expect(await get()).toMatchObject({
      ...timing,
      children: [{ startedAt: 2, endedAt: 5, wallMs: 3 }],
      status: "completed",
      tools: [
        { name: "grep", error: true },
        { name: "read", status: "completed", durationMs: 5, error: false },
      ],
      context: { percent: null },
      subagents: { running: 0 },
    });
  } finally {
    job.end("completed");
    db.close();
    await server.stop(true);
  }
});

test("session detail distinguishes a captured tool-less judge from pre-capture history", async () => {
  const officeDir = fixture(),
    root = join(officeDir, "evals"),
    path = join(officeDir, "judge.db");
  const db = new Database(path),
    server = startEvalServer({ officeDir, port: 0 }),
    job = startJob(root, "grade");
  try {
    db.exec(`CREATE TABLE session_v2(id,parent_id);
 CREATE TABLE session_message(id,session_id,type,data);
 CREATE TABLE session_part(message_id,type,data);
 INSERT INTO session_v2 VALUES('ses_j',NULL);
 INSERT INTO session_message VALUES(1,'ses_j','assistant','{"cost":1}');`);
    const finish = job.start({ case: id("example"), judge: id("j"), model: "p/m" });
    const url = new URL("/api/jobs/" + job.jobId + "/sessions/ses_j", server.url);
    const detail = async () => await (await fetch(url)).json();
    finish.observe(snapshot(path, "ses_j", "running", 0, {})!);
    expect(await detail()).toMatchObject({ role: "judge", tools: [], metrics: { toolCalls: 0 } });
    const final = snapshot(path, "ses_j", "completed", 1, {})!;
    const footprint = { peakRssBytes: 1_000_000, diskBytes: 250_000, cpuSeconds: 1.5 };
    const shared = { serverId: "one-server", firstTokenAt: Date.now() };
    finish.observe({ ...final, footprint, ...shared });
    finish("completed", final.metrics);
    job.end("cancelled");
    expect(await detail()).toMatchObject({ status: "completed", tools: [], footprint, ...shared });
    expect(listJobs(root).recent[0]).toMatchObject({
      state: "cancelled",
      machinePeaks: { samples: 2 },
    });
    const room = await fetch(new URL("/api/room", server.url));
    expect(await room.json()).toMatchObject({
      machine: {
        fits: [{ model: "p/m", kind: "judge", samples: 1, confidence: "low", footprint }],
      },
    });

    const [stored] = listJobs(root).recent;
    stored.sessions[0].tools = null;
    atomic(join(root, "runs/.jobs", job.jobId + ".json"), JSON.stringify(stored));
    expect(await detail()).toMatchObject({ tools: null });
  } finally {
    job.end("completed");
    db.close();
    await server.stop(true);
  }
});

test("private reports bind only to loopback and reject writes", async () => {
  const officeDir = fixture();
  const server = startEvalServer({ officeDir, port: 0, serveHost: "viewer.example" });
  try {
    for (const [host, status] of [
      ["hostile.example", 403],
      ["viewer.example.attacker.test", 403],
      ["viewer.example:443", 200],
      ["localhost", 200],
      ["[::1]:80", 200],
    ] as const) {
      expect(
        (await fetch(new URL("/api/health", server.url), { headers: { Host: host } })).status,
      ).toBe(status);
    }
  } finally {
    await server.stop(true);
  }
  for (const host of ["0.0.0.0", "::", "192.0.2.1", "example.org"]) {
    expect(() => startEvalServer({ officeDir, host, port: 0 })).toThrow("loopback");
  }
  const api = createEvalApi({
    listRuns: fail,
    loadRun: fail,
    loadAllRuns: fail,
  });
  expect(
    (await api(new Request("http://localhost/api/questions", { method: "POST" }))).status,
  ).toBe(405);
});
test("machine samples need no provider access; room viewers share one Go reading per minute", async () => {
  let now = 0,
    calls = 0;
  const usage = cachedUsage(
    async () => {
      calls++;
      return [];
    },
    () => now,
  );
  await Promise.all([usage(), usage()]);
  now = 59_999;
  await usage();
  expect(calls).toBe(1);
  now++;
  await usage();
  expect(calls).toBe(2);
  const server = startEvalServer({ officeDir: fixture(), port: 0 });
  try {
    expect(await (await fetch(new URL("/api/machine", server.url))).json()).toMatchObject({
      cores: expect.any(Number),
      fits: [],
    });
  } finally {
    await server.stop(true);
  }
});

test("an absent configured bundle leaves the API available; invalid viewer paths still fail startup", async () => {
  const officeDir = fixture(),
    webDir = join(officeDir, "missing");
  const server = startEvalServer({ officeDir, webDir, port: 0, basePath: "/results" });
  try {
    for (const path of ["/results/", "/results/app.js"]) {
      const response = await fetch(new URL(path, server.url));
      expect(response.status).toBe(503);
      expect(await response.text()).toContain("Build the viewer");
    }
    expect(await (await fetch(new URL("/results/api/health", server.url))).json()).toMatchObject({
      ok: true,
    });
  } finally {
    await server.stop(true);
  }
  writeFileSync(webDir, "file");
  expect(() => startEvalServer({ officeDir, webDir, port: 0 })).toThrow("directory");
  expect(() => startEvalServer({ officeDir, webDir: join(webDir, "invalid"), port: 0 })).toThrow();
});

test("broken runs and missing references isolate only their own evidence", async () => {
  const officeDir = fixture(),
    root = join(officeDir, "evals");
  seed(officeDir, "intact", "demo");
  atomic(join(root, "runs/broken/run.json"), "{}");
  atomic(join(root, "definitions/demo/eval.yaml"), "title: Demo");
  atomic(
    join(root, "panels/first.yaml"),
    "id: first\nprocessReference: process-references/reference.md\njudges: [{id: judge, model: other/first#medium}]",
  );
  const server = startEvalServer({ officeDir, port: 0 });
  const get = async (path: string) => (await fetch(new URL(path, server.url))).json();
  try {
    expect(await get("/api/runs")).toMatchObject([{ runId: "intact" }]);
    expect(await get("/api/evals")).toMatchObject([{ runCount: 1 }]);
    expect(await get("/api/runs/intact?panel=first")).toMatchObject({
      variants: [{ meanScore: null }],
    });
    expect(await get("/api/runs/intact?panel=second")).toMatchObject({
      variants: [{ meanScore: 3 }],
    });
    atomic(join(root, "process-references/reference.md"), "");
    expect(await get("/api/runs/intact?panel=first")).toMatchObject({
      variants: [{ meanScore: 8 }],
    });
  } finally {
    await server.stop(true);
  }
});

test("ordinary run projects checks, grades and findings without stored paths or credentials", async () => {
  const officeDir = fixture(),
    marker = crypto.randomUUID();
  seed(officeDir, "sealed", "demo", marker);
  atomic(join(officeDir, "evals/definitions/demo/eval.yaml"), `title: ${marker}`);
  const server = startEvalServer({ officeDir, port: 0 });
  const get = async (path: string) => (await fetch(new URL(path, server.url))).json();
  try {
    const before = await get("/api/runs/sealed?panel=first");
    expect(before).toMatchObject({
      trials: [
        {
          checks: [{ id: "check", status: "passed", output: marker }],
          grades: [
            {
              judge: { displayName: "First · medium" },
              score: 8,
              reason: marker,
              counted: true,
              defects: [{ id: "bug", found: true }],
              falseAlarms: [{ severity: "important", text: "Not a bug" }],
            },
          ],
        },
      ],
    });
    expect(JSON.stringify(before)).not.toMatch(
      /outputPath|sessionId|packetDigest|unblind|Second · medium/,
    );
    protect(marker);
    expect(JSON.stringify(await get("/api/runs/sealed?panel=first"))).not.toContain(marker);
    expect(await get("/api/evals")).toMatchObject([{ title: "[redacted]" }]);
  } finally {
    await server.stop(true);
  }
});

test("viewer rejects overlapping private roots and rechecks resolved assets", async () => {
  const officeDir = fixture(),
    library = join(officeDir, "evals"),
    privateRoot = join(library, "references"),
    webDir = join(library, "web");
  atomic(join(privateRoot, "demo/holdout/private.json"), "secret");
  symlinkSync(privateRoot, join(library, "alias"));
  for (const path of [library, privateRoot, join(library, "audits"), join(library, "alias/demo")]) {
    expect(() => startEvalServer({ officeDir, webDir: path, port: 0 })).toThrow("overlaps private");
  }
  atomic(join(webDir, "sub/private.json"), "private");
  const server = startEvalServer({ officeDir, webDir, port: 0 });
  try {
    rmSync(privateRoot, { recursive: true });
    symlinkSync(join(webDir, "sub"), privateRoot);
    expect((await fetch(new URL("/sub/private.json", server.url))).status).toBe(404);
  } finally {
    await server.stop(true);
  }
});

test("ordinary keys, grades and reviews are identical with no split, dev or holdout", async () => {
  const officeDir = fixture(),
    root = join(officeDir, "evals");
  const citation =
    "`packages/github/skills/github/SKILL.md:23` says offline. See src/core/x.ts:59–69 and README.md:204.";
  seed(officeDir, "work", "demo", citation);
  const folder = join(root, "definitions/demo/cases");
  atomic(
    join(folder, "one.yaml"),
    JSON.stringify({
      id: "one",
      prompt: "hello",
      expect: {
        kind: "defects",
        defects: [{ id: "bug", description: citation, evidence: "private-provenance" }],
      },
    }),
  );
  atomic(
    join(folder, "three.yaml"),
    "id: three\nprompt: review\nexpect: {kind: clean, provisional: true}",
  );
  const webDir = join(officeDir, "site");
  atomic(join(webDir, "build.json"), JSON.stringify({ buildId: "example" }));
  const server = startEvalServer({ officeDir, webDir, port: 0 });
  const request = (path: string) =>
    fetch(new URL("/api/" + path, server.url), { signal: AbortSignal.timeout(3000) });
  const get = async (path: string) => {
    const res = await request(path);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toMatch(
      /private-provenance|holdout|familiesSha256|private-canary|referenceSetId/,
    );
    expect(text).toContain(citation);
    return text;
  };
  const snapshot = () =>
    Promise.all(["evals/demo", "runs/work", "runs/work/trials/one__sample__rep-1"].map(get));
  try {
    const original = await snapshot();
    expect(JSON.parse(original[0]).cases).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "one",
          expect: {
            kind: "defects",
            provisional: false,
            acceptable: [],
            defects: [{ id: "bug", description: citation }],
          },
        }),
        expect.objectContaining({
          id: "three",
          expect: expect.objectContaining({ kind: "clean", provisional: true }),
        }),
      ]),
    );
    expect(JSON.parse(original[1]).trials[0].grades[0].reason).toBe(citation);
    for (const split of ["dev", "holdout"]) {
      const refs = join(root, "references/demo");
      const families = JSON.stringify({ one: "private-canary" });
      atomic(join(refs, "families.json"), families);
      atomic(
        join(refs, "splits.json"),
        JSON.stringify({
          familiesSha256: sha256(families),
          assignments: { "private-canary": split },
        }),
      );
      for (const file of ["source-labels.jsonl", "decoys.jsonl", "controls.jsonl"]) {
        atomic(join(refs, split, file), "private-canary");
      }
      expect(await snapshot()).toEqual(original);
      for (const name of ["private-pass", "private-control"]) {
        atomic(join(refs, "results/runs", name, "run.json"), "private-canary");
        for (const path of [
          "runs/" + name,
          "runs/" + name + "/trials/one__sample__rep-1",
          "runs/work/trials/" + name,
          "audit?runs=" + name,
        ]) {
          expect((await request(path)).status).toBe(404);
        }
      }
      for (const path of [
        "health",
        "version",
        "runs",
        "evals",
        "questions",
        "models",
        "audit",
        "audits",
        "changes",
        "judge-baseline",
        "jobs",
      ]) {
        const res = await request(path);
        expect(res.status).toBe(200);
        expect(await res.text()).not.toMatch(
          /private-canary|private-pass|private-control|familiesSha256|referenceSetId|"(split|references)":/,
        );
      }
      const reader = (await request("events")).body!.getReader();
      try {
        const next = async () => new TextDecoder().decode((await reader.read()).value);
        expect(await next()).toBe('event: version\ndata: {"buildId":"example"}\n\n');
        atomic(join(refs, split, "controls.jsonl"), "private-canary");
        atomic(join(root, "definitions/demo/eval.yaml"), "title: demo");
        expect(await next()).toBe("event: evals\ndata: {}\n\n");
      } finally {
        await reader.cancel();
      }
    }
  } finally {
    await server.stop(true);
  }
});

test("reviews preserve shell, URL, API and repository evidence while replacing known host values", async () => {
  const officeDir = fixture();
  const keep = [
    "`ssh://`",
    "https://github.com/…",
    "`// TODO`",
    "GET /api/runs/:id",
    "$/review",
    "`/bin/sh`",
    "--secret-file /dev/null --env-file /dev/null",
    "([P1]/[P2]),",
    "configs/<profile>/<target>/skills (src/core/paths.ts:160-166)",
    "~/.actrc",
    "~/.mindframe-z/homes/<alias>.lock",
    "./README.md:204",
    "1/2",
    "provider/model#high",
    "v1.2.3",
    "`GH_TOKEN: gh auth token`",
  ].join(" ");
  const examples = [
    ["-I" + officeDir + "/include", "-I[office]/include"],
    ["git -C" + homedir() + "/…", "git -C~/…"],
    ["~" + userInfo().username + "/office/…", "~/office/…"],
    [evalTemp + "/scratch/file", "[temp]/scratch/file"],
    [evalTemp + "/eval-home-abcdef/.secret", ".secret"],
    [
      evalTemp + "/eval-workspace-abc123/work-one__sample__rep-1/skills/github/SKILL.md:23",
      "skills/github/SKILL.md:23",
    ],
    ["[workspace]/src/core/x.ts:59–69", "src/core/x.ts:59–69"],
    ["file:///private/source.ts),", "[path]),"],
    [String.raw`C:\Users\example\file.md.;`, "[path].;"],
    [String.raw`\\host\private\file:`, "[path]:"],
    [".office/subagent-reports/session/report.md", "[path]"],
    ["session-reports/result.md", "[path]"],
  ];
  const message = (i: number) => keep + " " + examples.map((row) => row[i]).join(" ");
  seed(officeDir, "work", "demo", message(0));
  const server = startEvalServer({ officeDir, port: 0 });
  try {
    const res = await fetch(new URL("/api/runs/work/trials/one__sample__rep-1", server.url));
    expect(await res.json()).toMatchObject({ text: "Review text: " + message(1) });
  } finally {
    await server.stop(true);
  }
});

test("auth examples survive in reviews and judge reasons while known credentials are filtered", async () => {
  const officeDir = fixture(),
    secret = crypto.randomUUID();
  const examples = [
    "It sends Authorization: Bearer ${token} to the API; cookie: session handling is fine",
    "declares token: string",
    "`secret: env.SESSION_SECRET`",
    "Basic auth header",
  ].join("\n");
  seed(officeDir, "work", "demo", examples + "\n" + secret);
  protect(secret);
  const server = startEvalServer({ officeDir, port: 0 });
  try {
    const get = async (suffix: string) =>
      (await fetch(new URL("/api/runs/work" + suffix, server.url))).json();
    const filtered = examples + "\n[redacted]";
    expect(await get("?panel=first")).toMatchObject({
      trials: [{ grades: [{ reason: filtered }] }],
    });
    expect(await get("/trials/one__sample__rep-1")).toMatchObject({
      text: "Review text: " + filtered,
    });
  } finally {
    await server.stop(true);
  }
});

test("trial GET serves only the matching canonical ordinary review and filters private text", async () => {
  const officeDir = fixture();
  const key = "one__sample__rep-1";
  const root = join(officeDir, "evals"),
    secret = crypto.randomUUID();
  seed(
    officeDir,
    "work",
    "demo",
    "useful finding password=hidden-value .office/subagent-reports/session/report.md " + secret,
  );
  protect(secret);
  const server = startEvalServer({ officeDir, port: 0 });
  const get = (run: string, trial: string) =>
    fetch(new URL("/api/runs/" + run + "/trials/" + trial, server.url));
  try {
    const response = await get("work", key);
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain("Review text: useful finding");
    expect(body).not.toContain(secret);
    expect(body).toContain("password=hidden-value");
    expect(body).not.toMatch(/private|subagent-reports|outputPath|sessionId|artifacts/);
    expect((await get("work", key + "2")).status).toBe(404);
    expect((await get("work", "..%2Fprivate")).status).toBe(404);
    const source = join(root, "runs/work/artifacts", key + ".output");
    const target = join(root, "references/demo/results/runs/private/artifacts", key + ".output");
    atomic(target, "reference-control-canary");
    expect((await get("private", key)).status).toBe(404);
    rmSync(source);
    symlinkSync(target, source);
    expect((await get("work", key)).status).toBe(404);
  } finally {
    await server.stop(true);
  }
});

test("reference jobs retain anonymous model usage and identify invalid responses without session links", async () => {
  const officeDir = fixture(),
    root = join(officeDir, "evals");
  const server = startEvalServer({ officeDir, port: 0 });
  const job = startJob(root, "reference");
  const planId = sha256("private-plan");
  const runId = id("private-pass");
  try {
    job.plan({ eval: id("demo"), runId, planId, votes: 3 });
    for (const sid of ["private-old", "private-new", "private-ok"]) {
      const finish = job.start({ case: id("private-case"), judge: id("jury"), model: "p/m#high" });
      const metrics = summarizeSessionTree([], {});
      metrics.tokens.input = 123;
      metrics.reportedCost = 0.25;
      finish.observe({
        metrics,
        serverId: "private-server",
        sessions: [
          {
            sessionId: sid,
            rootId: sid,
            parentId: null,
            children: [],
            model: "p/m#high",
            startedAt: 1,
            endedAt: 2,
            status: "completed",
            statusReason: null,
            modelReason: null,
            steps: 1,
            currentTool: null,
            toolReason: null,
            tools: [],
            context: { model: "p/m#high", used: 123, limit: 200, percent: 61.5, reason: null },
            subagents: { total: 0, running: 0 },
            metrics,
          },
        ],
      });
      finish(
        sid === "private-ok" ? "completed" : "failed",
        metrics,
        sid === "private-new" ? sid : undefined,
      );
    }
    atomic(
      join(root, "references/demo/results/dev/runs", runId, "attempts/failed.json"),
      JSON.stringify({ status: "invalid", sessionId: "private-old", rawResponse: "private-body" }),
    );
    atomic(
      join(root, "references/demo/results/holdout/runs", runId, "attempts/other.json"),
      JSON.stringify({ status: "invalid", sessionId: "private-ok" }),
    );
    const body = await (await fetch(new URL("/api/jobs", server.url))).text();
    expect(body).not.toMatch(/private-|sessionId|parentId|rootId|serverId|children/);
    expect(body).not.toContain(planId);
    const rows: Array<{ status: string }> = JSON.parse(body).running[0].sessions;
    expect(rows).toHaveLength(3);
    expect(rows.map((s) => s.status)).toEqual(["invalid", "invalid", "completed"]);
    for (const row of rows) {
      expect(row).toMatchObject({
        case: "reference",
        role: "judge",
        model: "p/m#high",
        metrics: { tokens: { input: 123 }, reportedCost: 0.25 },
      });
    }
    expect(
      (await fetch(new URL("/api/jobs/" + job.jobId + "/sessions/private-old", server.url))).status,
    ).toBe(404);
  } finally {
    job.end("failed", "partial_judge_failure");
    await server.stop(true);
  }
});
