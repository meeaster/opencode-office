import { fixtureCli, fixtureCommand } from "./cli.fixture.ts";
import { seedPrices, recordUsage } from "./prices.fixture.ts";
import { serveFixture } from "./judge-server.fixture.ts";
import { expect, test, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, dirname } from "node:path";
import { listJobs, listRuns, store } from "../src/adapters/store.ts";
import { pinCase, workspace } from "../src/adapters/workspace.ts";
import { runChecks } from "../src/adapters/checks.ts";
import { metrics } from "../src/adapters/session-db.ts";
import { id, object, parseCase } from "../src/core/parse.ts";
import type { Json } from "../src/core/types.ts";
function git(cwd: string, ...args: Array<string>) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}
const roots: Array<string> = [];
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "eval-test-"));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});
function write(path: string, body: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
}
test("store refuses spec replacement and publishes only explicit snapshots", () => {
  const root = fixture();
  const s = store(root, id("test"));
  const spec = {
    questions: [],
    cells: [],
    eval: id("demo"),
    cases: [],
    variants: [],
    reps: 1,
    timeout: 10,
  };
  s.create(spec);
  expect(() => s.create({ ...spec, reps: 3 })).toThrow();
  expect(s.spec()).toEqual(spec);
  expect(existsSync(join(root, "reports"))).toBe(false);
  const diff = s.artifact(
    "k",
    "diff",
    "+Authorization: Bearer long-Secret91-diff-sentinel\n+password=placeholder",
  );
  expect(readFileSync(s.path(diff), "utf8")).not.toContain("sentinel");
  s.promote("md", "hello");
  expect(readFileSync(join(root, "reports/test.md"), "utf8")).toBe("hello");
});
test("pinned checkout excludes newer objects, refs, remotes and reflogs; captures new files", () => {
  const office = fixture(),
    repo = join(office, "repos/sample");
  write(join(repo, "base"), "before");
  git(repo, "init", "-q");
  function commit() {
    git(repo, "add", ".");
    git(
      repo,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.org",
      "commit",
      "-qm",
      "change",
    );
    return git(repo, "rev-parse", "HEAD");
  }
  const ref = commit();
  write(join(repo, "future"), "answer");
  const future = commit();
  git(repo, "tag", "solution");
  write(join(office, "packets/info"), "brief");
  const c = pinCase(
    office,
    office,
    parseCase({
      id: "demo",
      prompt: "work",
      workspace: [{ repo: "sample", ref }],
      packets: [{ from: "info", to: "docs/info" }],
    }),
  );
  const w = workspace(office, office, id(crypto.randomUUID()), "cell", c);
  try {
    expect(git(w.dir, "rev-parse", "HEAD")).toBe(ref);
    expect(git(w.dir, "rev-parse", "--abbrev-ref", "HEAD")).toBe("HEAD");
    expect(git(w.dir, "for-each-ref")).toBe("");
    expect(git(w.dir, "remote")).toBe("");
    expect(git(w.dir, "reflog")).toBe("");
    expect(() => git(w.dir, "cat-file", "-e", future)).toThrow();
    expect(readFileSync(join(w.dir, "docs/info"), "utf8")).toBe("brief");
    write(join(office, "packets/info"), "replaced");
    expect(() => workspace(office, office, id(crypto.randomUUID()), "cell", c)).toThrow(
      "Packet changed",
    );
    write(join(w.dir, "new"), "added");
    const diff = w.diff();
    expect(diff).toContain("+added");
    expect(diff).not.toContain("docs/info");
    expect(git(w.dir, "diff", "--cached")).toBe("");
  } finally {
    w.cleanup();
  }
  expect(existsSync(w.dir)).toBe(false);
  expect(git(repo, "rev-parse", "HEAD")).toBe(future);
});
test("hidden checks run outside scripts with workspace cwd and enforce deadline", async () => {
  const root = fixture(),
    cwd = join(root, "work");
  mkdirSync(cwd);
  write(join(root, "checks/test"), 'test ! -e test && grep ok "$EVAL_OUTPUT"');
  write(join(root, "output"), "ok");
  const checks = await runChecks(
    [
      { id: id("pass"), command: 'sh "$EVAL_CHECKS/test"' },
      {
        id: id("fail"),
        command:
          "echo GH_TOKEN: gh auth token; echo Bearer check91-Output-sentinel; echo password=check-error-sentinel >&2; exit 1",
      },
      { id: id("slow"), command: "sleep 15", timeoutSeconds: 1 },
    ],
    "k",
    cwd,
    join(root, "output"),
    join(root, "checks"),
  );
  expect(checks[1].output).toContain("GH_TOKEN: gh auth token");
  expect(checks[1].output).not.toContain("sentinel");
  expect(checks.map((c) => c.status)).toEqual(["passed", "failed", "timed_out"]);
});
test("SQLite reads descendants and counts tools without multiplying message tokens", () => {
  const path = join(fixture(), "db");
  const db = new Database(path, { create: true });
  db.run("CREATE TABLE session_v2(id,parent_id);");
  db.run("CREATE TABLE session_message(id,session_id,type,data)");
  db.run("CREATE TABLE session_part(message_id,type,data)");
  db.run("INSERT INTO session_v2 VALUES ('a',NULL),('b','a'),('c','b'),('d',NULL)");
  db.run(
    `INSERT INTO session_message SELECT id,id,'assistant','{"tokens":{"input":10,"output":2,"reasoning":0,"cache":{"read":0,"write":0}},"cost":1}' FROM session_v2`,
  );
  db.run(
    `INSERT INTO session_part VALUES ('c','tool','{"state":{"status":"completed"}}'),('c','tool','{"state":{"status":"error"}}')`,
  );
  db.close();
  expect(metrics(path, "a", {})).toMatchObject({
    subagents: 2,
    toolCalls: 2,
    errors: 1,
    reportedCost: 3,
    tokens: { input: 30 },
    partial: false,
  });
});
test("CLI validates, dry runs, isolates providers, resumes, grades and promotes", () => {
  const office = fixture(),
    root = join(office, "evals"),
    bin = join(office, "fake"),
    home = join(office, "home");
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    OFFICE_DIR: office,
    OFFICE_EVALS_OPENCODE_BIN: bin,
    OFFICE_EVALS_RESERVE_OPENCODE_GO: "none",
    OFFICE_EVALS_SUBSCRIPTION_PROVIDERS: "opencode-go",
    OPENCODE_CONFIG_CONTENT: "leak",
    LD_LIBRARY_PATH: join(office, "fixture-lib"),
    OPENCODE_CLAUDE_PATH: join(office, "fixture-claude"),
    XDG_DATA_HOME: join(home, "data"),
  };
  const preload = join(office, "go.js");
  write(
    preload,
    `const original=globalThis.fetch;globalThis.fetch=async(url,...args)=>String(url).startsWith("http://127.0.0.1:")?original(url,...args):Response.json({usage:Object.fromEntries(["rolling","weekly","monthly"].map(key=>[key,{percent:10,resetsAt:new Date(Date.now()+60000).toISOString()}]))});`,
  );
  function cli(...args: Array<string>) {
    if (["run", "grade"].includes(args[0]) && !args.includes("--dry-run")) {
      args.push("--budget", "1");
    }
    return execFileSync(
      process.execPath,
      fixtureCommand(
        [process.execPath, "--preload", preload, join(import.meta.dir, "../src/cli.ts"), ...args],
        { cwd: office, env },
      ).slice(1),
      {
        cwd: office,
        env,
        encoding: "utf8",
        stdio: "pipe",
      },
    );
  }
  write(
    join(root, "definitions/demo/cases/one.yaml"),
    "id: one\nprompt: hello\nchecks: [{ id: works, command: 'grep answer \"$EVAL_OUTPUT\"' }]",
  );
  write(
    join(root, "variants/plain.yaml"),
    "id: plain\nmodel: test/model\nenvironment: {kind: minimal, skills: [demo], instructions: [rules.md], mcps: [safe], projectConfig: disable}",
  );
  write(join(office, "skills/demo/SKILL.md"), "demo");
  write(join(office, "rules.md"), "rules");
  write(
    join(office, ".opencode/opencode.json"),
    '{"mcp":{"servers":{"safe":{"type":"local"},"hidden":{}}}}',
  );
  write(join(root, "panels/jury.yaml"), "id: jury\njudges: [{id: j, model: opencode-go/judge}]");
  mkdirSync(join(home, "data/opencode"), { recursive: true });
  const db = new Database(join(home, "data/opencode/opencode.db"), { create: true });
  db.run("CREATE TABLE credential(integration_id,active,time_created,value)");
  db.run(
    `INSERT INTO credential VALUES ('test',1,1,'{"type":"key","key":"fixture-opaque-review"}'),('opencode',1,1,'{"type":"key","key":"from-db-fixture"}'),('opencode',0,2,'{"type":"key","key":"other"}')`,
  );
  db.close();
  write(
    bin,
    `#!/bin/sh
set -eu
if [ "$1" = serve ]; then exec bun "${join(office, "serve.ts")}" serve; fi
case "$*" in *--standalone*) ;; *) exit 5;; esac
test -z "\${OPENCODE_CONFIG_CONTENT:-}"
test "$OPENCODE_DISABLE_PROJECT_CONFIG" = 1
case "$LD_LIBRARY_PATH" in */fixture-lib) ;; *) exit 9;; esac
case "$OPENCODE_CLAUDE_PATH" in */fixture-claude) ;; *) exit 10;; esac
grep -q fixture "$XDG_DATA_HOME/opencode/auth.json"
if grep -q other "$XDG_DATA_HOME/opencode/auth.json"; then exit 6; fi
prompt=$(cat)
if [ "$prompt" = hello ]; then
 grep -q demo "$OPENCODE_CONFIG_DIR/skills/demo/SKILL.md"
 if grep -q '"permissions"' "$OPENCODE_CONFIG_DIR/opencode.json"; then exit 10; fi
 grep -q rules "$OPENCODE_CONFIG_DIR/instruction-0.md"
 grep -q safe "$OPENCODE_CONFIG_DIR/opencode.json"
 if grep -q hidden "$OPENCODE_CONFIG_DIR/opencode.json"; then exit 7; fi
 bun -e '${recordUsage}' ses_trial
 echo '{"sessionID":"ses_trial","type":"text","part":{"text":"answer GH_TOKEN: gh auth token fixture-opaque-review Bearer long-Secret91-review-sentinel"}}'
else
 test ! -e "$OPENCODE_CONFIG_DIR/skills/demo"
 grep -Fq '"permissions":[{"action":"*","resource":"*","effect":"deny"}]' "$OPENCODE_CONFIG_DIR/opencode.json" || exit 9
 printf '%s' "$prompt" | grep -q 'Candidate A'
 printf '%s' "$prompt" | grep -Fq 'GH_TOKEN: gh auth token'
 if printf '%s' "$prompt" | grep -Eq "plain|fixture-opaque-review|review-sentinel"; then exit 8; fi
 grep -q '"opencode":' "$XDG_DATA_HOME/opencode/auth.json"
 grep -q from-db-fixture "$XDG_DATA_HOME/opencode/auth.json"
 bun -e '${recordUsage}' ses_judge
 echo '{"sessionID":"ses_judge","type":"text","part":{"text":"[{\\\\"label\\\\":\\\\"Candidate A\\\\",\\\\"score\\\\":8,\\\\"reason\\\\":\\\\"ok from-db-fixture Bearer long-Secret91-judge-sentinel\\\\"}]"}}'
fi
`,
  );
  chmodSync(bin, 0o700);
  write(join(office, "serve.ts"), serveFixture.replace("process.argv[1]", JSON.stringify(bin)));
  expect(cli("validate", "demo", "--variants", "plain", "--panel", "jury")).toContain(
    "Valid: 1 case, 1 setup",
  );
  expect(
    JSON.parse(cli("run", "demo", "--variants", "plain", "--dry-run", "--reps", "2")),
  ).toHaveLength(2);
  expect(existsSync(join(root, "runs"))).toBe(false);
  seedPrices(root, "demo", ["test/model"], ["opencode-go/judge"]);
  const matrix = fixtureCommand(
    [
      process.execPath,
      "--preload",
      preload,
      join(import.meta.dir, "../src/cli.ts"),
      "run",
      "demo",
      "--variants",
      "plain",
      "--budget",
      "1",
    ],
    { cwd: office, env },
  );
  expect(Bun.spawnSync(matrix, { cwd: office, env }).stdout.toString()).toContain("completed");
  expect(Bun.spawnSync(matrix, { cwd: office, env }).exitCode).toBe(6);
  const [run] = listRuns(root);
  expect(cli("run", "--resume", run)).toContain("0 pending");
  const stopped = fixtureCli(
    [
      process.execPath,
      "--preload",
      preload,
      join(import.meta.dir, "../src/cli.ts"),
      "grade",
      run,
      "--panel",
      "jury",
      "--budget",
      "1",
    ],
    {
      cwd: office,
      env: { ...env, OFFICE_EVALS_RESERVE_OPENCODE_GO: "daily", OFFICE_EVALS_ROOM_LIMIT: "10" },
    },
  );
  expect(stopped.exitCode).toBe(5);
  expect(stopped.stderr.toString()).toContain("reserve_stopped");
  expect(JSON.parse(cli("room"))).toMatchObject({
    latest: { complete: false, work: [] },
    providers: expect.arrayContaining([
      expect.objectContaining({
        provider: "opencode-go",
        windows: expect.arrayContaining([
          expect.objectContaining({ remainingPercent: 90, availablePercent: 90, nextStepAt: null }),
        ]),
      }),
    ]),
  });
  expect(cli("grade", run, "--panel", "jury")).toContain("1 grades");
  expect(cli("grade", run, "--panel", "jury")).toContain("0 grades");
  const report = JSON.parse(cli("report", run, "--format", "json"));
  expect(JSON.stringify(report)).not.toMatch(
    /fixture-opaque-review|review-sentinel|from-db-fixture|judge-sentinel/,
  );
  expect(report.grades[0].scores[0].reason).toContain("[redacted]");
  expect(report.costs.judge.billing).toBe("subscription");
  expect(report.variants[0]).toMatchObject({ passed: 1, scoresByPanel: [{ score: { mean: 8 } }] });
  expect(cli("report", run, "--panel", "jury")).toContain("## Panel: jury");
  expect(() => cli("report", run, "--panel", "missing")).toThrow("No grades");
  expect(cli("report", run, "--promote")).toBe(
    readFileSync(join(root, "reports", run + ".md"), "utf8"),
  );
});

test("personal launch records partial timeout and stream errors; resume skips both", () => {
  const office = fixture(),
    root = join(office, "evals"),
    bin = join(office, "opencode");
  write(join(root, "definitions/sample/cases/one.yaml"), "id: slow\nprompt: slow");
  write(join(root, "definitions/sample/cases/two.yaml"), "id: error\nprompt: error");
  write(join(root, "variants/p.yaml"), "id: p\nmodel: test/local\nenvironment: {kind: personal}");
  write(
    bin,
    `#!/bin/sh
case "$*" in *--standalone*) exit 1;; esac
if [ "$(cat)" = slow ]; then
 echo '{"sessionID":"ses_slow","type":"text","part":{"text":"partial"}}'
 sleep 20
else
 echo "Bearer stderr-sentinel" >&2
 echo '{"sessionID":"ses_error","type":"error","error":{"message":"private-provider-sentinel"}}'
fi`,
  );
  chmodSync(bin, 0o700);
  function cli(...args: Array<string>) {
    args.push("--budget", "1");
    return fixtureCli([process.execPath, join(import.meta.dir, "../src/cli.ts"), ...args], {
      cwd: office,
      env: {
        HOME: office,
        PATH: office + ":" + process.env.PATH,
        OFFICE_EVALS_DEFAULT_TIMEOUT: "1",
      },
    });
  }
  seedPrices(root, "sample", ["test/local"]);
  const first = cli("run", "sample", "--variants", "p", "--concurrency", "2");
  expect(first.exitCode).toBe(1);
  const [run] = listRuns(root);
  const s = store(root, id(run));
  const [failed, slow] = s.trials();
  expect(failed.outcome).toMatchObject({ status: "failed", reason: "provider_error", exitCode: 0 });
  expect(JSON.stringify(failed)).not.toContain("sentinel");
  expect(slow.outcome).toMatchObject({ status: "timed_out", sessionId: "ses_slow" });
  if (slow.outcome.status !== "timed_out" || !slow.outcome.partialOutputPath) {
    throw Error("Missing partial output");
  }
  expect(readFileSync(s.path(slow.outcome.partialOutputPath), "utf8")).toBe("partial");
  expect(cli("run", "--resume", run).stdout.toString()).toContain("0 pending");
});

test("external Claude login uses only subscription credentials and the model catalog", () => {
  const office = fixture(),
    home = join(office, "home"),
    root = join(office, "evals");
  const source = join(office, "custom-claude"),
    bin = join(office, "opencode"),
    dbPath = join(office, "host.db");
  write(join(source, ".credentials.json"), "fixture-login");
  for (const file of ["CLAUDE.md", "settings.json", "hooks/secret", "skills/example/SKILL.md"]) {
    write(join(source, file), "private");
  }
  write(join(home, ".claude.json"), "private");
  const db = new Database(dbPath, { create: true });
  db.run("CREATE TABLE credential(integration_id,active,time_created,value)");
  db.run(
    `INSERT INTO credential VALUES ('claude-agent',1,1,'{"type":"external","methodID":"claude-login"}')`,
  );
  db.run("CREATE TABLE kv(key TEXT PRIMARY KEY,value TEXT)");
  const key =
    "plugin:" +
    Buffer.from("opencode.provider.claude-agent", "utf16le").swap16().toString("hex") +
    ":models";
  db.run("INSERT INTO kv VALUES (?, 'fixture-models'),('unrelated','private')", [key]);
  db.close();
  write(join(root, "definitions/demo/cases/one.yaml"), "id: one\nprompt: hello");
  write(
    join(root, "variants/claude.yaml"),
    "id: claude\nmodel: claude-agent/opus#medium\nenvironment: {kind: minimal, skills: [], instructions: [], mcps: [], projectConfig: disable}",
  );
  write(
    bin,
    `#!/bin/sh
set -eu
test -z "\${ANTHROPIC_API_KEY:-}"
test -z "\${CLAUDE_CONFIG_DIR:-}"
test ! -e "$HOME/.claude.json"
test ! -e "$XDG_DATA_HOME/opencode/auth.json"
test "$(ls -A "$HOME/.claude")" = .credentials.json
test "$(stat -c %a "$HOME/.claude/.credentials.json")" = 600
grep -qx fixture-login "$HOME/.claude/.credentials.json"
if [ "$1" = auth ]; then
 test "$*" = 'auth login claude-agent --method claude-login --standalone'
 bun -e 'import {Database} from "bun:sqlite";new Database(process.env.OPENCODE_DB,{create:true}).run("CREATE TABLE kv(key TEXT PRIMARY KEY,value TEXT,time_created,time_updated)")'
else
 cat >/dev/null
 bun -e 'import {Database} from "bun:sqlite";const rows=new Database(process.env.OPENCODE_DB,{readonly:true}).query("SELECT value FROM kv").all();if(rows.length!==1||rows[0].value!=="fixture-models")process.exit(1)'
 bun -e '${recordUsage}' ses_claude
 echo '{"sessionID":"ses_claude","type":"text","part":{"text":"ok"}}'
fi`,
  );
  chmodSync(bin, 0o700);
  seedPrices(root, "demo", ["claude-agent/opus#medium"]);
  const result = fixtureCli(
    [
      process.execPath,
      join(import.meta.dir, "../src/cli.ts"),
      "run",
      "demo",
      "--variants",
      "claude",
      "--budget",
      "1",
    ],
    {
      cwd: office,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        OPENCODE_DB: dbPath,
        CLAUDE_CONFIG_DIR: source,
        ANTHROPIC_API_KEY: "must-not-pass",
        OFFICE_EVALS_OPENCODE_BIN: bin,
      },
    },
  );
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toContain("completed");
  expect(readFileSync(join(source, ".credentials.json"), "utf8")).toBe("fixture-login");
});

function minimalConfig(global: Json, overlay: Json = {}) {
  const office = fixture(),
    home = join(office, "home"),
    bin = join(office, "opencode");
  const config = join(office, "override.json");
  write(config, JSON.stringify(overlay));
  write(
    join(home, ".config/opencode/opencode.jsonc"),
    `// global definitions\n${JSON.stringify(global)}`,
  );
  write(
    bin,
    `#!/bin/sh
set -eu
cat >/dev/null
test -z "\${OPENCODE_CONFIG:-}"
cp "$OPENCODE_CONFIG_DIR/opencode.json" "$PWD/observed.json"
echo '{"sessionID":"ses_example","type":"text","part":{"text":"ok"}}'
`,
  );
  chmodSync(bin, 0o700);
  const script = `import {invoke} from ${JSON.stringify(join(import.meta.dir, "../src/adapters/opencode.ts"))};
    await invoke(process.cwd(),process.cwd(),{model:"example/org/model#high",
      environment:{kind:"minimal",skills:[],instructions:[],mcps:[],projectConfig:"disable"}},"hello",10);`;
  execFileSync(process.execPath, ["--no-env-file", "--config=/dev/null", "-e", script], {
    cwd: office,
    stdio: "pipe",
    env: {
      HOME: home,
      PATH: process.env.PATH,
      OPENCODE_CONFIG: config,
      OFFICE_EVALS_OPENCODE_BIN: bin,
    },
  });
  return object(JSON.parse(readFileSync(join(office, "observed.json"), "utf8")));
}

test("minimal forwards only the requested global model and safe metadata through an unrelated overlay", () => {
  const model = {
    name: "Example",
    family: "demo",
    releaseDate: "2026-01-01",
    limit: { context: 1000, output: 100 },
    capabilities: {
      tools: true,
      temperature: true,
      input: ["text"],
      output: ["text"],
      reasoning: { supported: true, effort: ["low", "high"] },
    },
    settings: { thinkingSummaries: "auto" },
  };
  const provider = {
    name: "Demo",
    package: "@opencode/ai/providers/openai-compatible",
    settings: { baseURL: "https://example.invalid/v1" },
  };
  const personal = {
    instructions: ["private"],
    mcp: { servers: { hidden: {} } },
    agent: { private: {} },
    skills: ["private"],
    permission: {},
    apiKey: "private",
    headers: { Authorization: "private" },
  };
  const global = {
    ...personal,
    providers: {
      other: { models: { "org/model": model } },
      example: {
        ...provider,
        ...personal,
        settings: { ...provider.settings, ...personal },
        models: {
          unrelated: {},
          "org/model": {
            ...model,
            ...personal,
            settings: { ...model.settings, ...personal },
            limit: { ...model.limit, secret: "private" },
            capabilities: { ...model.capabilities, secret: "private" },
            variants: { high: { body: { secret: "private" } } },
          },
        },
      },
    },
  };
  expect(
    minimalConfig(global, { ...personal, providers: { example: { models: { other: {} } } } }),
  ).toEqual({
    instructions: [],
    mcp: { servers: {} },
    providers: { example: { ...provider, models: { "org/model": model } } },
  });
});

test("minimal skips unrelated providers and refuses credential-bearing endpoints before starting OpenCode", () => {
  const providers = {
    example: {
      settings: { baseURL: "https://example.invalid/v1?token=private" },
      models: { other: {} },
    },
  };
  expect(minimalConfig({ providers })).toEqual({ instructions: [], mcp: { servers: {} } });
  expect(() =>
    minimalConfig({
      providers: { example: { ...providers.example, models: { "org/model": {} } } },
    }),
  ).toThrow("Unsupported minimal provider endpoint");
});

test("only the approved bootstrap plan can dispatch and the job records its ID", () => {
  const office = fixture(),
    root = join(office, "evals"),
    bin = join(office, "fixture");
  const path = join(root, "definitions/demo/cases/one.yaml");
  write(path, "id: one\nprompt: original");
  write(
    join(root, "variants/a.yaml"),
    "id: a\nmodel: fixture/test\nenvironment: {kind: minimal, skills: [], instructions: [], mcps: [], projectConfig: disable}",
  );
  write(
    bin,
    `#!/usr/bin/env bun
 await Bun.stdin.text();
 process.argv.push("ses_trial");
 ${recordUsage}
 console.log(JSON.stringify({sessionID:"ses_trial",type:"text",part:{text:"answer"}}));`,
  );
  chmodSync(bin, 0o700);
  const args = [
    "run",
    "demo",
    "--case",
    "one",
    "--variants",
    "a",
    "--concurrency",
    "8",
    "--bootstrap-usd",
    "0.1",
    "--budget",
    "1",
  ];
  function invoke(...flags: Array<string>) {
    return Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli.ts"), ...flags], {
      cwd: office,
      env: {
        PATH: process.env.PATH,
        HOME: office,
        OFFICE_DIR: office,
        OFFICE_EVALS_OPENCODE_BIN: bin,
      },
    });
  }
  const preview = invoke(...args, "--dry-run").stderr.toString();
  const plan = /Plan ID: ([a-f0-9]{64})/.exec(preview)?.[1];
  if (!plan) {
    throw Error(preview);
  }
  expect(preview).toContain("bootstrap concurrency 1");
  expect(invoke(...args).exitCode).toBe(6);
  expect(invoke(...args.slice(0, -1), "2", "--plan", plan).stderr.toString()).toContain(
    "changed: budget",
  );
  expect(invoke(...args.map((v) => (v === "0.1" ? "0.2" : v)), "--plan", plan).exitCode).toBe(6);
  write(path, "id: one\nprompt: changed");
  const stale = invoke(...args, "--plan", plan);
  expect(stale.exitCode).toBe(6);
  expect(stale.stderr.toString()).toContain("changed: cases");
  expect(listRuns(root)).toEqual([]);
  write(path, "id: one\nprompt: original");
  const live = invoke(...args, "--plan", plan);
  expect(live.exitCode, live.stderr.toString()).toBe(0);
  expect(listJobs(root).recent[0]).toMatchObject({
    planId: plan,
    limits: { byKind: { review: 1, judge: 1 } },
  });
});

test("approval binds review.md, skill tree and model settings and executes the verified bytes", () => {
  const office = fixture(),
    root = join(office, "evals"),
    bin = join(office, "fixture");
  write(join(root, "definitions/demo/cases/one.yaml"), "id: one\nprompt: review");
  write(
    join(root, "variants/a.yaml"),
    "id: a\nmodel: fixture/test\nenvironment: {kind: minimal, skills: [review], instructions: [review.md], mcps: [local], projectConfig: disable}",
  );
  const files = [
    [join(office, "review.md"), "original", "edited"],
    [join(office, "skills/review/SKILL.md"), "skill", "changed"],
    [join(office, "skills/review/docs/help"), "guide", "changed"],
    [
      join(office, ".opencode/opencode.json"),
      '{"mcp":{"local":{"command":["original"]}}}',
      '{"mcp":{"local":{"command":["updated"]}}}',
    ],
    [
      join(office, "provider.json"),
      '{"providers":{"fixture":{"models":{"test":{"name":"before"}}}}}',
      '{"providers":{"fixture":{"models":{"test":{"name":"after"}}}}}',
    ],
  ];
  for (const [path, body] of files) {
    write(path, body);
  }
  seedPrices(root, "demo", ["fixture/test"]);
  const results = join(office, "seen");
  write(
    bin,
    `#!/usr/bin/env bun
 await Bun.stdin.text();
 const dir=process.env.OPENCODE_CONFIG_DIR;
 const seen=await Promise.all(["instruction-0.md","skills/review/SKILL.md","skills/review/docs/help","opencode.json"].map(p=>Bun.file(dir+"/"+p).text()));
 require("node:fs").appendFileSync(${JSON.stringify(results)},JSON.stringify(seen).replaceAll(dir,"HOME")+"\\n");
 for(const [path,,next] of ${JSON.stringify(files)})await Bun.write(path,next);
 process.argv.push("ses_trial");
 ${recordUsage}
 console.log(JSON.stringify({sessionID:"ses_trial",type:"text",part:{text:"answer"}}));`,
  );
  chmodSync(bin, 0o700);
  const invoke = (...args: Array<string>) =>
    Bun.spawnSync(
      [
        process.execPath,
        join(import.meta.dir, "../src/cli.ts"),
        "run",
        "demo",
        "--variants",
        "a",
        "--reps",
        "2",
        "--concurrency",
        "1",
        "--budget",
        "1",
        ...args,
      ],
      {
        cwd: office,
        env: {
          HOME: office,
          PATH: process.env.PATH,
          OFFICE_DIR: office,
          OPENCODE_CONFIG: files[4][0],
          OFFICE_EVALS_OPENCODE_BIN: bin,
        },
      },
    );
  const preview = () => /Plan ID: ([a-f0-9]{64})/.exec(invoke("--dry-run").stderr.toString())?.[1];
  const plan = preview();
  if (!plan) {
    throw Error(invoke("--dry-run").stderr.toString());
  }
  for (const [path, body, next] of files) {
    write(path, next);
    expect(preview(), path).not.toBe(plan);
    expect(invoke("--plan", plan).exitCode, path).toBe(6);
    write(path, body);
  }
  expect(listRuns(root)).toEqual([id("prices")]);
  const live = invoke("--plan", plan);
  expect(live.exitCode, live.stderr.toString()).toBe(0);
  const seen = readFileSync(results, "utf8").trim().split("\n");
  expect(seen).toHaveLength(2);
  expect(seen[0]).toContain("original");
  expect(seen[0]).toContain("before");
  expect(seen[1]).toBe(seen[0]);
  const ref = join(root, "process-references/process.md");
  write(ref, "criteria");
  const grade = (...args: Array<string>) =>
    Bun.spawnSync(
      [
        process.execPath,
        join(import.meta.dir, "../src/cli.ts"),
        "grade",
        listRuns(root)[0],
        "--judges",
        "fixture/test",
        "--case",
        "one",
        "--bootstrap-usd",
        "0.1",
        "--budget",
        "1",
        "--process-ref",
        ref,
        ...args,
      ],
      {
        cwd: office,
        env: {
          HOME: office,
          PATH: process.env.PATH,
          OFFICE_DIR: office,
          OFFICE_EVALS_OPENCODE_BIN: bin,
        },
      },
    );
  const result = grade("--dry-run");
  const approved = /Plan ID: ([a-f0-9]{64})/.exec(result.stderr.toString())?.[1];
  if (!approved) {
    throw Error(result.stderr.toString());
  }
  write(ref, "different");
  expect(grade("--plan", approved).exitCode).toBe(6);
  write(ref, "criteria");
  write(
    join(root, "definitions/demo/cases/one.yaml"),
    "id: one\nprompt: review\nrubric: {criteria: [changed]}",
  );
  expect(grade("--plan", approved).exitCode).toBe(6);
});
