import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect as secure } from "node:tls";
import { installAnsweredHook } from "../src/adapters/answered.ts";
import { buildLaunch, providerRoute } from "../src/adapters/builds.ts";
import { gateway } from "../src/adapters/gateway.ts";
import {
  answeredBy,
  checkRoles,
  checkResult,
  eligibility,
  junit,
  loggedModels,
  notRun,
  parseBuildChecks,
  parseBuildRecord,
  sideModels,
  transcriptModels,
} from "../src/core/builds.ts";
import type { BuildChecks, BuildRecord } from "../src/core/builds.ts";
import { caseRevision, sha256 } from "../src/core/identity.ts";
import { planner } from "../src/core/increment.ts";
import { id, parseVariant, parseCase, parseSpec } from "../src/core/parse.ts";
import { checkMentions } from "../src/core/patch.ts";

const digest = "a".repeat(64);
const image = "sha256:" + digest;
const definition = {
  id: id("shouts"),
  behavior: "Prints upper case",
  essential: true,
  tests: 2,
  command: "bun test",
  timeoutSeconds: 120,
};
const task = {
  id: "greeting",
  prompt: "Add a flag",
  workspace: [{ repo: "greeter", ref: "main" }],
  build: { image, checks: [definition] },
};
const attempt = { exitCode: 0, timedOut: false, wallMs: 5, output: "" };
const suite = (...tests: Array<string>) =>
  `<?xml version="1.0"?>\n<testsuites tests="9"><testsuite name="x">${tests.join("")}</testsuite></testsuites>`;
const ok = `<testcase name="a" time="0.1" />`;
const bad = `<testcase name="b &lt;c&gt;"><failure message="x &gt; y"><![CDATA[<testcase name="fake"/>]]></failure></testcase>`;
const skip = `<testcase name="s"><skipped/></testcase>`;

test("a check passes only on proof that every declared test ran", () => {
  const verdict = (report: string | null, change: Partial<typeof attempt> = {}) => {
    const { status, reason } = checkResult(definition, { ...attempt, ...change, report });
    return `${status} ${reason}`;
  };
  expect(verdict(suite(ok, ok))).toBe("passed null");
  expect(verdict(suite(ok, ok, skip))).toBe("passed null");
  expect(verdict(suite(ok, bad), { exitCode: 1 })).toBe("failed test_failed");
  expect(verdict(suite(ok, bad))).toBe("failed test_failed");
  expect(verdict(suite(ok, ok), { exitCode: 1 })).toBe("failed nonzero_exit");
  expect(verdict(null)).toBe("did_not_run no_report");
  expect(verdict(null, { exitCode: 1 })).toBe("did_not_run no_report");
  expect(verdict(suite())).toBe("did_not_run wrong_test_count");
  expect(verdict(suite(ok))).toBe("did_not_run wrong_test_count");
  expect(verdict(suite(ok, ok, ok))).toBe("did_not_run wrong_test_count");
  expect(verdict(suite(skip, skip))).toBe("did_not_run wrong_test_count");
  expect(verdict(suite(ok, ok), { timedOut: true })).toBe("did_not_run timed_out");
  for (const broken of ["", "ok", suite(ok, ok).slice(0, -5), suite(ok) + suite(ok), "<html/>"]) {
    expect(verdict(broken)).toBe("did_not_run invalid_report");
  }
  expect(junit(suite(ok, bad))).toEqual([
    { name: "a", status: "passed" },
    { name: "b <c>", status: "failed" },
  ]);
});

const row = (message: string, model: string, requestedModel = "claude-opus-5-6") =>
  JSON.stringify({ type: "assistant", requestedModel, message: { id: message, model } });
test("only responses that did the build work decide who answered", () => {
  const requested = "claude-agent/claude-opus-5-6#medium";
  const status = (models: Array<string>) =>
    answeredBy(requested, models, "claude-transcript").status;
  expect(status(["claude-opus-5-6", "claude-opus-5-6-20261201"])).toBe("match");
  expect(status(["claude-opus-5-5"])).toBe("mismatch");
  expect(status(["claude-opus-5-6", "claude-opus-5-5"])).toBe("mixed");
  expect(status(["claude-opus-5-60"])).toBe("mismatch");
  expect(status([])).toBe("unknown");

  // An alias accepts any one version of its family and records which it was.
  const alias = (models: Array<string>) =>
    answeredBy("claude-agent/opus#medium", models, "claude-transcript");
  expect(alias(["claude-opus-5-6", "claude-opus-5-6"])).toMatchObject({
    status: "match",
    answered: [{ model: "claude-opus-5-6", responses: 2 }],
  });
  expect(alias(["claude-opus-5-5", "claude-opus-5-5-20261001"]).status).toBe("match");
  expect(alias(["claude-opus-5-5", "claude-opus-5-6"]).status).toBe("mixed");
  expect(alias(["claude-opus-5-6", "claude-sonnet-5-6"]).status).toBe("mixed");
  expect(alias(["claude-sonnet-5-6"]).status).toBe("mismatch");
  expect(alias([]).status).toBe("unknown");

  // Content blocks repeat a message ID. Local errors and truncated lines name no model.
  const responses = transcriptModels(
    [
      row("1", "claude-opus-5-6"),
      row("1", "claude-opus-5-6"),
      row("2", "claude-opus-5-6"),
      row("3", "<synthetic>"),
      row("4", "claude-opus-5-5").slice(0, -4),
    ].join("\n"),
  );
  expect(responses).toEqual(["claude-opus-5-6", "claude-opus-5-6"]);
  const usage = { "claude-opus-5-6": {}, "claude-haiku-5-5": {} };
  const state = JSON.stringify({ projects: { "/work/repo": { lastModelUsage: usage } } });
  expect(
    answeredBy(requested, responses, "claude-transcript", sideModels(state, responses)),
  ).toEqual({
    requested,
    answered: [{ model: "claude-opus-5-6", responses: 2 }],
    auxiliary: [{ model: "claude-haiku-5-5", purpose: "unspecified" }],
    status: "match",
    source: "claude-transcript",
  });
  // Finding no summary must not read as "no other model was used".
  expect(sideModels("", responses)).toBeNull();
  expect(sideModels(JSON.stringify({ projects: { x: {} } }), responses)).toBeNull();
  // A redirect of a build response still counts, whatever the summary says.
  const redirected = transcriptModels(
    [row("1", "claude-opus-5-6"), row("2", "claude-opus-5-5")].join("\n"),
  );
  expect(status(redirected)).toBe("mixed");

  const log = loggedModels(
    `{"model":"gpt-a","kind":"primary"}\n{"model":"gpt-mini","kind":"title"}\n{"model":"gpt-b","ki`,
  );
  expect(log).toEqual({
    responses: ["gpt-a"],
    auxiliary: [{ model: "gpt-mini", purpose: "title" }],
  });
});

function records(change: Partial<BuildRecord> = {}) {
  const build: BuildRecord = {
    method: "build-v1",
    trialKey: "greeting__a__rep-1",
    createdAt: 5,
    end: { status: "finished" },
    wallMs: 1,
    model: answeredBy("p/m", ["m"], "provider-response", []),
    patch: {
      status: "saved",
      path: "artifacts/a.patch",
      sha256: digest,
      bytes: 1,
      files: 1,
      added: 1,
      removed: 0,
    },
    sessionsPath: null,
    outputPath: null,
    metrics: null,
    inputs: {
      caseRevision: digest,
      promptSha256: digest,
      commit: "b".repeat(40),
      tree: "c".repeat(40),
      image,
      dependenciesSha256: null,
      opencode: "2.6.4",
    },
    network: [],
    cleanup: "removed",
    ...change,
  };
  const passed = checkResult(definition, { ...attempt, report: suite(ok, ok) });
  const checks: BuildChecks = {
    method: "build-checks-v1",
    trialKey: build.trialKey,
    createdAt: 6,
    buildCreatedAt: 5,
    patchSha256: digest,
    checksRevision: digest,
    apply: "applied",
    cleanup: "removed",
    checks: [passed],
    mentions: [],
  };
  return { build, checks, passed };
}
test("only a finished build by the requested model with passing essential checks is eligible", () => {
  const { build, checks, passed } = records();
  expect(parseBuildRecord(JSON.parse(JSON.stringify(build)))).toEqual(build);
  expect(parseBuildChecks(JSON.parse(JSON.stringify(checks)))).toEqual(checks);
  const reasons = (b: Partial<BuildRecord>, c: Partial<BuildChecks> | null = {}, rev?: string) =>
    eligibility({ ...build, ...b }, c && { ...checks, ...c }, rev).reasons;
  expect(reasons({})).toEqual([]);
  expect(reasons({}, {}, digest)).toEqual([]);
  expect(reasons({}, {}, "b".repeat(64))).toEqual(["stale_checks"]);
  expect(reasons({}, null)).toEqual(["not_checked"]);
  expect(reasons({}, { patchSha256: "b".repeat(64) })).toEqual(["not_checked"]);
  expect(reasons({}, { buildCreatedAt: 4 })).toEqual(["not_checked"]);
  expect(reasons({}, { apply: "invalid" })).toEqual(["patch_invalid"]);
  expect(reasons({}, { checks: [] })).toEqual(["essential_did_not_run"]);
  expect(reasons({}, { checks: [{ ...passed, status: "failed" }] })).toEqual(["essential_failed"]);
  expect(reasons({}, { checks: [passed, { ...notRun(definition, "timed_out") }] })).toEqual([
    "essential_did_not_run",
  ]);
  expect(
    reasons({}, { checks: [passed, { ...passed, essential: false, status: "failed" }] }),
  ).toEqual([]);
  expect(reasons({ end: { status: "timed_out" } })).toEqual(["build_timed_out"]);
  expect(reasons({ patch: { status: "unavailable", reason: "too_large" } })).toEqual([
    "patch_unavailable",
  ]);
  const unknown = answeredBy("p/m", [], "provider-response");
  expect(eligibility({ ...build, model: unknown }, checks)).toEqual({
    eligible: true,
    reasons: [],
    flags: ["model_unknown"],
  });
});

test("a patch that names the checks or their variables needs a look before it counts", () => {
  const patch = (...lines: Array<string>) =>
    `diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -4,1 +4,${lines.length + 1} @@\n kept /checks\n${lines.map((l) => `+${l}\n`).join("")}`;
  const seen = (...lines: Array<string>) => checkMentions(patch(...lines)).map((m) => m.line);
  expect(
    seen(
      'readFileSync("/checks/check.test.ts")',
      "const ok = 1;",
      "process.env.EVAL_REPORT",
      "../../../checks",
      "/checks",
    ),
  ).toEqual([5, 7, 8, 9]);
  expect(
    seen("src/checks/a.ts", "./checks", "../checks", "/checksum", "/checks-out", "evaluate(x)"),
  ).toEqual([]);
  const { build, checks, passed } = records();
  const mentions = checkMentions(patch('open("/checks")'));
  expect(mentions).toEqual([{ path: "a.ts", line: 5, text: 'open("/checks")' }]);
  const reasons = (c: Partial<BuildChecks>) => eligibility(build, { ...checks, ...c }).reasons;
  expect(reasons({ mentions })).toEqual(["mentions_checks"]);
  expect(reasons({ mentions, accepted: true })).toEqual([]);
  expect(reasons({ mentions, checks: [{ ...passed, status: "failed" }] })).toEqual([
    "essential_failed",
    "mentions_checks",
  ]);
});
test("build cases are strict and leave review case revisions alone", () => {
  const build = parseCase(task);
  expect(build.build?.limits).toEqual({ timeoutSeconds: 1800, memoryMiB: 6144, cpus: 4 });
  for (const change of [
    { packets: [{ from: "a", to: "b" }] },
    { checks: [{ id: "x", command: "true" }] },
    { expect: { kind: "clean" } },
    { workspace: [] },
    { build: { ...task.build, image: "office:latest" } },
    { build: { ...task.build, checks: [{ ...definition, essential: false }] } },
    { build: { ...task.build, checks: [{ ...definition, tests: 0 }] } },
    { build: { ...task.build, dependencies: { archive: "../x.tar", sha256: digest } } },
  ]) {
    expect(() => parseCase({ ...task, ...change })).toThrow();
  }
  const { build: _, ...review } = parseCase(task);
  expect(caseRevision(review)).toBe(
    sha256(JSON.stringify([review.id, review.prompt, review.workspace, undefined, []])),
  );
  // Correcting a check keeps the build; changing its conditions does not.
  const revised = (change: object) =>
    caseRevision(parseCase({ ...task, build: { ...task.build, ...change } }));
  expect(revised({ checks: [{ ...definition, tests: 3 }] })).toBe(caseRevision(build));
  expect(revised({ limits: { timeoutSeconds: 5 } })).not.toBe(caseRevision(build));

  const spec = { eval: "x", questions: [], variants: [], cells: [], reps: 1, timeout: 1 };
  const pinned = { ...task, build: { ...task.build, checksSha256: digest } };
  expect(parseSpec({ ...spec, cases: [pinned] }).cases).toHaveLength(1);
  expect(() => parseSpec({ ...spec, cases: [task] })).toThrow("pinned build checks");
  expect(() => parseSpec({ ...spec, cases: [pinned, { id: "review", prompt: "Review" }] })).toThrow(
    "mix",
  );
});

test("the gateway forwards TLS for its provider and nothing else", async () => {
  const upstream = createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", () => socket.end());
  }).listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const address = (server: { address(): unknown }) => {
    const value = server.address();
    if (!value || typeof value !== "object" || !("port" in value)) {
      throw Error("No port");
    }
    return Number(value.port);
  };
  const targets: Array<string> = [];
  const route = providerRoute("openai", "claude-agent");
  expect(route.env).toBe("EVALS_GATEWAY_HOSTS=chatgpt.com,api.anthropic.com");
  expect(providerRoute("openai", "openai").hosts).toEqual(["chatgpt.com"]);
  expect(() => providerRoute("openai", "simulated")).toThrow();
  const proxy = gateway(route.hosts, 0, (host: string) => {
    targets.push(host);
    return { host: "127.0.0.1", port: address(upstream) };
  });
  await once(proxy, "listening");
  const port = address(proxy);
  const closed = (socket: Socket) =>
    new Promise((resolve) => {
      socket.on("error", () => {}).on("close", resolve);
    });
  const hello = async (servername: string) => {
    const socket = secure({ host: "127.0.0.1", port, servername, rejectUnauthorized: false });
    await closed(socket);
  };
  try {
    await hello("chatgpt.com");
    await hello("api.anthropic.com");
    await hello("evil.example.net");
    await hello("chatgpt.com.evil.net");
    await hello("");
    const plain = connect(port, "127.0.0.1", () => {
      plain.write("CONNECT github.com:443 HTTP/1.1\r\nHost: api.example.com\r\n\r\n");
    });
    await closed(plain);
    expect(targets).toEqual(["chatgpt.com", "api.anthropic.com"]);
  } finally {
    proxy.close();
    upstream.close();
  }
});

type Credential = { provider: string; active?: number; value: object };
const inAnHour = () => Date.now() + 3_600_000;
const oauth = (n = 1) => ({
  type: "oauth",
  access: `fixture-access-${n}`,
  refresh: `fixture-refresh-${n}`,
  expires: inAnHour(),
});
const claudeLogin = { type: "external", methodID: "claude-login" };
/** What a container would be given on a machine with these saved sign-ins. */
function signIns(credentials: Array<Credential>) {
  const root = mkdtempSync(join(tmpdir(), "build-login-"));
  try {
    const db = new Database(join(root, "host.db"), { create: true });
    db.run("CREATE TABLE credential(integration_id,active,time_created,value)");
    for (const { provider, active = 1, value } of credentials) {
      db.run("INSERT INTO credential VALUES (?,?,1,?)", [provider, active, JSON.stringify(value)]);
    }
    db.close();
    mkdirSync(join(root, "claude"));
    writeFileSync(
      join(root, "claude/.credentials.json"),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "fixture-access-2",
          refreshToken: "fixture-refresh-2",
          expiresAt: inAnHour(),
        },
        other: "private",
      }),
    );
    writeFileSync(join(root, "opencode"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    const result = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, "build-login.fixture.ts"), root],
      {
        env: {
          PATH: process.env.PATH,
          HOME: root,
          OPENCODE_DB: join(root, "host.db"),
          CLAUDE_CONFIG_DIR: join(root, "claude"),
          OFFICE_EVALS_OPENCODE_BIN: join(root, "opencode"),
        },
      },
    );
    expect(result.stderr.toString()).toBe("");
    const output = result.stdout.toString();
    expect(output).not.toMatch(/fixture-refresh|fixture-key|private/);
    const found: Record<
      | "openaiGo"
      | "claudeGo"
      | "pair"
      | "reverse"
      | "claude"
      | "openai"
      | "expired"
      | "buildConfig"
      | "judgeConfig",
      string
    > = JSON.parse(output);
    return found;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
test("a container gets an active subscription sign-in it cannot refresh", () => {
  const found = signIns([
    { provider: "claude-agent", value: claudeLogin },
    { provider: "openai", value: oauth() },
  ]);
  expect(found).toMatchObject({
    claude: expect.stringContaining("fixture-access-2"),
    openai: expect.stringContaining("fixture-access-1"),
    pair: expect.stringContaining("fixture-access-2"),
    reverse: expect.stringContaining("fixture-access-1"),
    expired: "The sign-in expires before this work could finish. Refresh it, then retry",
  });
});

test("one isolated plugin records responses for both providers by session", () => {
  const dir = mkdtempSync(join(tmpdir(), "answer-hook-"));
  try {
    installAnsweredHook(dir, ["openai", "opencode-go"]);
    const stub = join(dir, "node_modules/@opencode/plugin");
    mkdirSync(stub, { recursive: true });
    writeFileSync(join(stub, "index.js"), "export const Plugin = {define: x => x};");
    const fixture = `
const plugin = (await import("./plugins/eval-answered/index.js")).default;
const handlers = {};
await plugin.setup({session:{hook(type,fn,{providerID}){ handlers[providerID+":"+type]=fn; }}});
await handlers["openai:experimental.ws.receive"]({sessionID:"lead",kind:"primary",frame:JSON.stringify({type:"response.completed",response:{model:"gpt-6.1-terra"}})});
await handlers["opencode-go:http.response"]({sessionID:"child",kind:"primary",response:new Response('data: {"model":"deepseek-v4.1-flash"}')});
`;
    const child = Bun.spawnSync(
      [process.execPath, "--no-install", "--no-env-file", "--config=/dev/null", "-e", fixture],
      { cwd: dir, env: { HOME: dir } },
    );
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    const log = readFileSync(join(dir, "answered-models"), "utf8");
    expect(loggedModels(log, "lead").responses).toEqual(["gpt-6.1-terra"]);
    expect(loggedModels(log, "child").responses).toEqual(["deepseek-v4.1-flash"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("both leads stage Go alongside their own subscription and protect both access tokens", () => {
  const leads = [
    { provider: "openai", value: oauth() },
    { provider: "claude-agent", value: claudeLogin },
  ];
  const pair = (value: Credential["value"]) => signIns([...leads, { provider: "opencode", value }]);
  const found = pair(oauth(3));
  const go = expect.objectContaining({ access: "fixture-access-3", refresh: "" });
  expect(JSON.parse(found.openaiGo)).toEqual({
    openai: expect.objectContaining({ access: "fixture-access-1", refresh: "" }),
    opencode: go,
  });
  expect(JSON.parse(found.claudeGo)).toEqual({ opencode: go });
  const key = pair({ type: "key", key: "fixture-key" });
  const expired = pair({ ...oauth(3), expires: Date.now() + 1000 });
  const inactive = signIns([...leads, { provider: "opencode", active: 0, value: oauth(3) }]);
  for (const name of ["openaiGo", "claudeGo"] as const) {
    expect(key[name]).toContain("API key");
    expect(expired[name]).toContain("expires");
    expect(inactive[name]).toContain("active subscription");
  }
});

test("an API key or an inactive sign-in never enters a container", () => {
  const key = { type: "key", key: "fixture-key" };
  const rejected = signIns([
    { provider: "openai", value: oauth() },
    { provider: "claude-agent", value: key },
  ]);
  expect(rejected.pair).toContain("API key");
  const expired = signIns([
    { provider: "openai", value: { ...oauth(), expires: Date.now() } },
    { provider: "claude-agent", value: claudeLogin },
  ]);
  expect(expired.reverse).toContain("expires");
  const keys = signIns([
    { provider: "claude-agent", value: key },
    { provider: "openai", value: key },
  ]);
  for (const provider of ["claude-agent", "openai"]) {
    expect(keys[provider === "openai" ? "openai" : "claude"]).toBe(
      `Containers can't use an API key. Connect ${provider} with its subscription sign-in first`,
    );
  }
  const inactive = signIns([
    { provider: "claude-agent", active: 0, value: claudeLogin },
    { provider: "openai", active: 0, value: oauth() },
    // The active record decides, even with a usable sign-in next to it.
    { provider: "claude-agent", active: 1, value: key },
  ]);
  expect(inactive.openai).toBe(
    "Containers need an active subscription sign-in. Connect openai first",
  );
  expect(inactive.claude).toContain("can't use an API key");
});

test("the web tools stay blocked in the configuration a launch writes", () => {
  const found = signIns([{ provider: "openai", value: oauth() }]);
  for (const written of [found.buildConfig, found.judgeConfig]) {
    expect(JSON.parse(written)).toMatchObject({
      websearch: false,
      permissions: [
        { action: "*", resource: "*", effect: "allow" },
        { action: "websearch", resource: "*", effect: "deny" },
        { action: "webfetch", resource: "*", effect: "deny" },
      ],
    });
  }
});

test("each role must answer at its own effort and all children must be direct builders", () => {
  const main = "claude-agent/opus#medium",
    worker = "openai/gpt-6.1-terra#xhigh";
  const lead = {
    id: "p",
    parent: null,
    agent: "orchestrator",
    models: [main],
    responses: ["claude-opus-5-6"],
  };
  const child = {
    id: "c",
    parent: "p",
    agent: "builder",
    models: [worker],
    responses: ["gpt-6.1-terra"],
  };
  const verify = (sessions: Parameters<typeof checkRoles>[2]) =>
    checkRoles(main, worker, sessions, "ready").violation;
  expect(verify([lead, child])).toBeNull();
  const go = "opencode-go/deepseek-v4.1-flash#high";
  const flash = { ...child, models: [go], responses: ["deepseek-v4.1-flash"] };
  for (const parent of [lead, { ...lead, models: child.models, responses: child.responses }]) {
    const verifyGo = (builder: typeof flash) =>
      checkRoles(parent.models[0], go, [parent, builder], "ready").violation;
    expect(verifyGo(flash)).toBeNull();
    expect(verifyGo({ ...flash, models: [go.replace("#high", "#low")] })).toBe("wrong_builder");
    expect(verifyGo({ ...flash, responses: ["other"] })).toBe("wrong_builder");
  }
  const change = { command: "bun test", paths: ["report.xml", "file with spaces.ts"] };
  expect(
    checkRoles(main, worker, [lead, child], "ready\nstart\n" + JSON.stringify(change)),
  ).toMatchObject({ violation: null, shellChanges: [change] });
  expect(checkRoles(main, worker, [lead, child], "ready\nedit").violation).toBe(
    "orchestrator_edit",
  );
  expect(checkRoles(main, worker, [lead, child], "ready\nstart\n{").violation).toBe(
    "unverified_roles",
  );
  expect(
    checkRoles(main, worker, [{ ...lead, responses: ["claude-opus-5-5"] }, child], "ready").answered
      .answered,
  ).toEqual([{ model: "claude-opus-5-5", responses: 1 }]);
  expect(verify([lead])).toBe("no_delegation");
  expect(
    verify([
      { ...lead, models: [worker] },
      { ...child, models: [main] },
    ]),
  ).toBe("wrong_orchestrator");
  expect(verify([{ ...lead, responses: ["claude-sonnet-5-6"] }, child])).toBe("wrong_orchestrator");
  expect(verify([lead, { ...child, responses: [...child.responses, "other"] }])).toBe(
    "wrong_builder",
  );
  expect(verify([lead, child, { ...child, parent: "c", id: "nested" }])).toBe("wrong_builder");
  expect(verify([lead, { ...child, models: [worker.replace("xhigh", "low")] }])).toBe(
    "wrong_builder",
  );
  expect(verify([{ ...lead, models: [main.replace("medium", "high")] }, child])).toBe(
    "wrong_orchestrator",
  );
  expect(verify([lead, { ...child, responses: [] }])).toBe("unverified_roles");
  expect(checkRoles(main, worker, [lead, child], "ready\nstart").violation).toBe(
    "unverified_roles",
  );
});

test("orchestration is saved, priced and admitted as one build with two roles", () => {
  const solo = {
    id: "solo",
    model: "openai/gpt-6.3-astra#medium",
    environment: {
      kind: "minimal",
      projectConfig: "disable",
      skills: [],
      mcps: [],
      instructions: [],
    },
  };
  const pair = { ...solo, id: "team", builder: "claude-agent/sonnet#low" };
  const variant = parseVariant(pair);
  const go = "opencode-go/deepseek-v4.1-flash#high";
  for (const model of [solo.model, pair.builder]) {
    const launch = buildLaunch(".", parseVariant({ ...pair, model, builder: go }));
    expect(launch.settings).toMatchObject({ agents: { builder: { model: go } } });
  }
  expect(() => buildLaunch(".", parseVariant({ ...pair, model: go }))).toThrow("lead");
  for (const model of ["claude-agent/opus#medium", solo.model, "openai/gpt-6.2-sol#medium"]) {
    for (const builder of ["openai/gpt-6.1-terra#xhigh", pair.builder]) {
      expect(parseVariant({ ...pair, model, builder })).toMatchObject({ model, builder });
    }
  }
  expect(JSON.stringify(parseVariant(solo))).not.toContain("orchestration");
  expect(parseVariant(structuredClone(variant))).toEqual(variant);
  expect(variant.orchestration?.version).toBe("orchestrator-v2");
  expect(() => parseVariant({ ...pair, builder: "claude-agent/sonnet" })).toThrow();
  const c = parseCase(task);
  const spec = {
    eval: id("greeter"),
    cases: [c],
    variants: [variant],
    questions: [],
    cells: [],
    reps: 1,
    timeout: 100,
  };
  const plan = (budget: number, blocked = false) =>
    planner([], {}, budget, {
      caseId: c.id,
      bootstrapUsd: 1,
      privateHolds: blocked ? [{ provider: "claude-agent", createdAt: 1 }] : [],
    }).matrix(spec);
  expect(plan(4)[0].subject).toMatchObject({ usd: 2, reservedUsd: 4 });
  expect(plan(3)).toHaveLength(0);
  expect(plan(4, true)).toHaveLength(0);
});
