import { audit } from "./audit.fixture.ts";
import { fixtureCommand, fixtureCli, startFixture } from "./cli.fixture.ts";
import { grade, pendingGrades } from "../src/adapters/judges.ts";
import { judgeExecutor } from "../src/adapters/judge-executor.ts";
import { spendingLimit } from "../src/core/budget.ts";
import { providerLimits } from "../src/core/quota.ts";
import { sha256 } from "../src/core/identity.ts";
import { seedPrices, recordUsage } from "./prices.fixture.ts";
import { serveFixture } from "./judge-server.fixture.ts";
import { answerKeyVersion, promptVersion } from "../src/core/blind.ts";
import { expect, test, afterEach } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redact, safeOutput } from "../src/adapters/redaction.ts";
import { readdirSync } from "node:fs";
import { quotaSignal } from "../src/adapters/opencode.ts";

import { releaseQuota, listJobs, listRuns, store, loadRuns } from "../src/adapters/store.ts";
import { planMatrix } from "../src/core/matrix.ts";
import { parseSpec, id, parseTrial, parseGrade } from "../src/core/parse.ts";
import { aggregateRun, formatMarkdownReport } from "../src/core/report.ts";
import { formatAuditMarkdown } from "../src/core/audit.ts";
import { createEvalApi } from "../src/core/web-api.ts";

test("OpenCode terminal errors and scheduled retries carry quota signals; normal content is ignored", () => {
  const retry = {
    type: "retry",
    timestamp: 123,
    sessionID: "ses_fixture",
    messageID: "msg_fixture",
    attempt: 2,
    nextRetryAt: 456,
    error: { type: "provider.rate-limit", message: "Slow down", status: 429, retryAfterMs: 2000 },
  };
  expect(quotaSignal("stdout", JSON.stringify(retry))).toEqual({ kind: "rate" });
  expect(
    quotaSignal(
      "stdout",
      JSON.stringify({ ...retry, error: { status: 429, type: "provider.quota" } }),
    ),
  ).toMatchObject({ kind: "quota" });
  for (const error of [
    { type: "provider.quota", message: "Balance depleted" },
    { type: "provider.rate-limit", message: "Slow down" },
    { type: "provider.go-limit", message: "" },
    { type: "unknown", message: "You exceeded your current quota." },
    { type: "provider.invalid-request", status: 402, message: "Request refused" },
    { type: "provider.internal", response: { body: '{"error":{"status":"RESOURCE_EXHAUSTED"}}' } },
    { name: "APIError", data: { statusCode: 429, message: "wait" } },
  ]) {
    expect(
      quotaSignal("stdout", JSON.stringify({ type: "error", sessionID: "ses_example", error })),
    ).toBeDefined();
  }
  for (const line of [
    "HTTP/2 429",
    "HTTP 402",
    "statusCode: 429",
    "insufficient credits",
    "usage_limit_exceeded",
    "rate-limit reached",
    "Too Many Requests",
    "subscription limit reached",
  ]) {
    expect(quotaSignal("stderr", line)).toBeDefined();
  }
  for (const event of [
    { type: "text", part: { text: "HTTP 429 quota exceeded" } },
    { type: "tool_use", part: { state: { status: "error", error: "rate limit" } } },
    {
      type: "retry",
      error: { type: "provider.transport", status: 503, message: "Unavailable", retryAfterMs: 429 },
    },
    { type: "error", error: { type: "provider.auth", status: 401, message: "Unauthorized" } },
  ]) {
    expect(quotaSignal("stdout", JSON.stringify(event))).toBeUndefined();
  }
  expect(quotaSignal("stderr", "Parsed 429 bytes in 402 ms")).toBeUndefined();
});

test("matrix preserves recorded failures and leaves quota cells pending", () => {
  const cases = [{ id: id("task") }],
    variants = [{ id: id("v") }];
  const [first, second, third] = planMatrix(cases, variants, 3, []);
  const quota = {
    status: "quota_exhausted",
    provider: "demo",
    model: "demo/a",
    message: "HTTP 429",
    wallMs: 1,
  };
  expect(
    planMatrix(cases, variants, 3, [
      parseTrial({ createdAt: 1, ...first, outcome: quota }),
      { ...second, outcome: { status: "failed", wallMs: 1, exitCode: 1, reason: "process_exit" } },
    ]),
  ).toEqual([first, third]);
  expect(() =>
    parseTrial({ createdAt: 1, ...first, outcome: { ...quota, provider: "other" } }),
  ).toThrow();
  expect(() =>
    parseGrade({
      createdAt: 1,
      draw: 1,
      promptVersion: promptVersion(undefined),
      answerKeyVersion: answerKeyVersion(undefined),
      ...quota,
      judge: { id: "j", model: "demo/a" },
      panel: "p",
      seed: 1,
      processRef: sha256(""),
      packetDigest: sha256(""),
      unblind: {},
      scores: [{ score: 9 }],
    }),
  ).toThrow();
});

const roots: Array<string> = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});
function fixture() {
  const office = mkdtempSync(join(tmpdir(), "eval-quota-"));
  roots.push(office);
  const root = join(office, "evals"),
    bin = join(office, "fake"),
    log = join(office, "calls");
  for (const dir of ["definitions/demo/cases", "variants", "panels"]) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  for (const name of ["one", "two"]) {
    writeFileSync(join(root, `definitions/demo/cases/${name}.yaml`), `id: ${name}\nprompt: answer`);
  }
  for (const [name, model] of [
    ["a", "limited/a#low"],
    ["b", "limited/b"],
    ["c", "independent/c"],
  ]) {
    writeFileSync(
      join(root, `variants/${name}.yaml`),
      `id: ${name}\nmodel: ${model}\nenvironment: {kind: minimal, skills: [], instructions: [], mcps: [], projectConfig: disable}`,
    );
  }
  writeFileSync(
    join(root, "panels/p.yaml"),
    `id: p
judges:
 - {id: first, model: limited/judge}
 - {id: second, model: limited/other}
 - {id: third, model: independent/judge}`,
  );
  seedPrices(
    root,
    "demo",
    ["limited/a#low", "limited/b", "independent/c"],
    ["limited/judge", "limited/other", "independent/judge"],
  );
  function fake(mode: "retry" | "stderr" | "ok" | "failed") {
    writeFileSync(
      bin,
      `#!/usr/bin/env bun
${serveFixture}
import {appendFileSync} from "node:fs";
const model=process.argv[process.argv.indexOf("--model")+1],mode=${JSON.stringify(mode)};
const prompt=await Bun.stdin.text();
appendFileSync(${JSON.stringify(log)},model+"\\n");
if(model==="limited/judge" && mode==="failed"){process.exit(1)}else if(model.startsWith("limited/") && mode==="retry"){
  process.stdout.write('{"type":"retry","sessionID":"ses_example","attempt":2,"error":{"type":"provider.');
  setTimeout(()=>console.log('quota","status":402,"message":"private detail"}}'),5);
  setTimeout(()=>appendFileSync(${JSON.stringify(log)},"RETRIED\\n"),1200);
}else if(model.startsWith("limited/") && mode==="stderr"){
  const {Database}=await import("bun:sqlite");
  const db=new Database(process.env.OPENCODE_DB);
  db.exec("CREATE TABLE session_v2(id,parent_id);CREATE TABLE session_message(id,session_id,type,data);CREATE TABLE session_part(message_id,type,data);INSERT INTO session_v2 VALUES('ses_q',NULL)");
  db.run("INSERT INTO session_message VALUES(1,'ses_q','assistant',?)",[JSON.stringify({cost:0.12,tokens:{input:19}})]);
  console.log(JSON.stringify({type:"step_finish",sessionID:"ses_q"}));
  console.error("HTTP 402 private detail");
  process.exitCode=1;
}else{
  process.argv.push("ses_example");
  ${recordUsage}
  const text=prompt==="answer"?"quota is a word":JSON.stringify(JSON.parse(prompt.split("\\n")[1]).candidates.map(({label})=>({label,score:8,reason:"ok"})));
  console.log(JSON.stringify({type:"text",sessionID:"ses_example",part:{text}}));
}`,
    );
    chmodSync(bin, 0o700);
  }
  function cli(...args: Array<string>) {
    const child = fixtureCli(
      [
        process.execPath,
        "--no-env-file",
        "--config=/dev/null",
        join(import.meta.dir, "../src/cli.ts"),
        ...args,
        ...(args[0] === "release-quota" ? [] : ["--budget", "1"]),
      ],
      {
        cwd: office,
        env: {
          PATH: process.env.PATH,
          HOME: office,
          OFFICE_DIR: office,
          OFFICE_EVALS_OPENCODE_BIN: bin,
          OFFICE_EVALS_REVIEW_CONCURRENCY: "1",
          OFFICE_EVALS_PROVIDER_LIMITED_CONCURRENCY: "1",
        },
      },
    );
    return { code: child.exitCode, err: child.stderr.toString(), out: child.stdout.toString() };
  }
  function calls() {
    const result = readFileSync(log, "utf8").trim().split("\n").filter(Boolean);
    writeFileSync(log, "");
    return result;
  }
  return { root, cli, calls, fake, runId: () => id(listRuns(root)[0]) };
}

async function reports(
  root: string,
  runId: ReturnType<typeof id>,
  expected: { quotaExhausted: number; quotaExhaustedGrades: number; quotaExhaustedVotes: number },
) {
  const handler = createEvalApi({
    listRuns: () => [runId],
    loadRun: () => loadRuns(root, [runId])[0],
    loadAllRuns: (ids) => loadRuns(root, ids),
  });
  const report = await handler(new Request(`http://localhost/api/runs/${runId}`));
  const auditResponse = await handler(new Request("http://localhost/api/audit"));
  expect(await report.json()).toMatchObject(expected);
  expect(await auditResponse.json()).toMatchObject({ ops: { ...expected, failureRate: 0 } });
}

test("run interrupts a pending retry, stops dispatch, records quota and keeps held providers out of resume", async () => {
  const f = fixture();
  f.fake("retry");
  const result = f.cli("run", "demo", "--variants", "a,b,c");
  expect(result.code).toBe(3);
  expect(result.err).toContain("provider limited, model limited/a#low");
  expect(f.calls()).toEqual(["limited/a#low"]);
  const run = f.runId(),
    s = store(f.root, run);
  const report = aggregateRun(loadRuns(f.root, [run])[0]);
  expect(report.variants[0]).toMatchObject({ failed: 0, quotaExhausted: 1, scoresByPanel: [] });
  expect(JSON.stringify(report)).not.toContain("private detail");
  expect(formatMarkdownReport(report)).toContain("Quota exhausted: 1 trials");
  const summary = audit(loadRuns(f.root, [run]));
  expect(formatAuditMarkdown(summary)).toContain("Quota exhausted: 1 trials");
  await reports(f.root, run, {
    quotaExhausted: 1,
    quotaExhaustedGrades: 0,
    quotaExhaustedVotes: 0,
  });
  f.fake("ok");
  expect(f.cli("run", "--resume", run, "--variants", "a").code).toBe(3);
  expect(f.calls()).toEqual([]);
  expect(f.cli("run", "--resume", run).code).toBe(3);
  expect(f.calls()).toEqual(["independent/c", "independent/c"]);
  expect(s.trials().filter((t) => t.outcome.status === "completed")).toHaveLength(2);
});

test("judge stderr quota marks a whole bundle without scores; explicit grading skips the held provider", async () => {
  const f = fixture();
  f.fake("ok");
  expect(f.cli("run", "demo", "--variants", "a,c").code).toBe(0);
  f.calls();
  f.fake("stderr");
  const run = f.runId(),
    s = store(f.root, run);
  const args = ["grade", run, "--panel", "p", "--judges", "limited/judge,limited/other"];
  const result = f.cli(...args);
  expect(result.code).toBe(3);
  expect(listJobs(f.root).recent[0]).toMatchObject({
    kind: "grade",
    runIds: [run],
    panel: "p",
    state: "quota_stopped",
    votes: { planned: 4, done: 0, running: [] },
  });
  expect(result.err).toContain("provider limited, model limited/judge");
  expect(f.calls()).toEqual(["limited/judge"]);
  const grades = s.grades();
  expect(grades).toHaveLength(1);
  expect(grades.find((g) => g.status === "quota_exhausted")).toMatchObject({
    provider: "limited",
    message: "HTTP 402",
    metrics: { partial: true, reportedCost: 0.12, tokens: { input: 19 } },
    scores: [],
  });
  expect(audit(loadRuns(f.root, [run])).judges).toEqual([]);
  await reports(f.root, run, {
    quotaExhausted: 0,
    quotaExhaustedGrades: 1,
    quotaExhaustedVotes: 2,
  });
  f.fake("ok");
  const selected = ["grade", run, "--judges", "limited/judge,independent/judge"];
  const preview = JSON.parse(f.cli(...selected, "--dry-run").out);
  expect(preview).toMatchObject([
    { judge: { model: "independent/judge" } },
    { judge: { model: "independent/judge" } },
  ]);
  expect(f.cli(...selected).code).toBe(3);
  expect(f.calls()).toEqual(["independent/judge", "independent/judge"]);
  expect(s.grades()).toHaveLength(3);
  expect(s.grades().flatMap((g) => g.scores)).toHaveLength(4);
  expect(f.cli(...args).err).toContain("quota_exhausted");
  expect(f.cli("release-quota", "limited").err).toContain("interactive terminal");
  expect(JSON.parse(f.cli(...args, "--dry-run").out)).toHaveLength(0);
  releaseQuota(f.root, id("limited"));
  expect(JSON.parse(f.cli(...args, "--dry-run").out)).toHaveLength(4);
});

test("a pending judge is visible until the response arrives and malformed grades finish failed", async () => {
  const f = fixture();
  f.fake("ok");
  expect(f.cli("run", "demo", "--variants", "c", "--case", "one").code).toBe(0);
  const run = f.runId();
  const started = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const gate = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch() {
      started.resolve();
      await release.promise;
      return new Response("ok");
    },
  });
  const office = join(f.root, ".."),
    bin = join(office, "fake");
  writeFileSync(
    bin,
    `#!/usr/bin/env bun
${serveFixture}
 await Bun.stdin.text();
 await fetch("${gate.url}");
 if(process.argv.includes("limited/other")){
   process.argv.push("ses_good");
   ${recordUsage}
   console.log(JSON.stringify({type:"text",sessionID:"ses_good",part:{text:JSON.stringify([{label:"Candidate A",score:8,reason:"ok"}])}}));
   process.exit(0);
 }
 console.log(JSON.stringify({type:"text",sessionID:"ses_bad",part:{text:"private malformed response Bearer invalid-sentinel"}}));`,
  );
  const child = startFixture(
    [
      process.execPath,
      "--no-env-file",
      "--config=/dev/null",
      join(import.meta.dir, "../src/cli.ts"),
      "grade",
      run,
      "--panel",
      "p",
      "--judges",
      "limited/judge,limited/other",
      "--budget",
      "1",
    ],
    {
      cwd: office,
      env: {
        HOME: office,
        OFFICE_DIR: office,
        OFFICE_EVALS_OPENCODE_BIN: bin,
        OFFICE_EVALS_REVIEW_CONCURRENCY: "1",
        OFFICE_EVALS_PROVIDER_LIMITED_CONCURRENCY: "1",
        PATH: process.env.PATH,
      },
      stderr: "pipe",
    },
  );
  try {
    await Promise.race([started.promise, child.exited]);
    expect(listJobs(f.root).running).toMatchObject([
      {
        kind: "grade",
        phase: "grading",
        state: "running",
        panel: "p",
        runIds: [run],
        eval: "demo",
        votes: { planned: 2, done: 0, running: [{ case: "one", judge: "first" }] },
      },
    ]);
    release.resolve();
    expect(await child.exited).toBe(1);
    const jobs = listJobs(f.root);
    expect(jobs.running).toHaveLength(0);
    expect(jobs.recent[0]).toMatchObject({
      state: "failed",
      reason: "partial_judge_failure",
      votes: { running: [], done: 1 },
    });
    expect(JSON.stringify(jobs)).not.toContain("private malformed");
    const dir = join(f.root, "runs", run, "attempts");
    const attempt = JSON.parse(readFileSync(join(dir, readdirSync(dir)[0]), "utf8"));
    expect(JSON.stringify(attempt)).not.toContain("invalid-sentinel");
    expect(attempt).toMatchObject({
      status: "invalid",
      rawResponse: "private malformed response [redacted]",
      validationError: expect.stringContaining("JSON Parse error"),
    });
    const report = audit(loadRuns(f.root, [run]));
    expect(
      report.judges.some((j) => j.requests === 1 && j.invalid === 1 && j.invalidRate === 1),
    ).toBe(true);
    expect(store(f.root, run).grades()).toHaveLength(1);
    expect(JSON.stringify(report)).not.toContain("private malformed");
    expect(redact('Bearer example-value {"token":"example-value"}')).not.toContain("example-value");
  } finally {
    release.resolve();
    await gate.stop(true);
    await child.exited;
  }
});

test("reports preserve examples and remove URL credentials and signatures", () => {
  const payload = {
    note: "Basic checks pass. const token = await getToken()",
    source: "https://test:sentinel@example.org/?X-Amz-Signature=sentinel",
    nested: { password: "example" },
    votes: 3,
  };
  const output = safeOutput(JSON.stringify(payload));
  expect(output).not.toContain("sentinel");
  expect(JSON.parse(output)).toMatchObject({
    votes: 3,
    note: payload.note,
    nested: payload.nested,
  });
});

test("a terminal judge failure leaves the next queued session runnable", () => {
  const f = fixture();
  f.fake("ok");
  expect(f.cli("run", "demo", "--variants", "c", "--case", "one").code).toBe(0);
  const run = f.runId();
  f.fake("failed");
  const result = f.cli("grade", run, "--panel", "p", "--judges", "limited/judge,limited/other");
  expect(result.code).toBe(1);
  expect(store(f.root, run).attempts()).toMatchObject([{ status: "failed" }]);
  expect(store(f.root, run).grades()).toMatchObject([{ judge: { id: "second" } }]);
  expect(listJobs(f.root).recent[0]).toMatchObject({
    state: "failed",
    reason: "partial_judge_failure",
    votes: { done: 1 },
  });
});

test("a judge that cannot start a session records a failed attempt without charging the reservation", async () => {
  const f = fixture();
  f.fake("ok");
  expect(f.cli("run", "demo", "--variants", "c", "--case", "one").code).toBe(0);
  const office = join(f.root, ".."),
    s = store(f.root, f.runId());
  const panel = { id: id("p"), judges: [{ id: id("first"), model: "limited/judge" }] };
  const [request] = pendingGrades(s.spec().cases, s, panel, "", 1);
  const limit = spendingLimit(1);
  await using executor = judgeExecutor(
    office,
    { quota: () => {}, rate: () => {} },
    join(office, "missing"),
  );
  expect(
    await grade(executor, s, { ...request, reservedUsd: 0.4 }, 5, providerLimits(), limit),
  ).toBe(false);
  expect(limit.balance().spent).toBe(0);
  expect(s.attempts()).toMatchObject([{ status: "failed" }]);
});

test("an ordinary judge whose usage was lost keeps its reservation and stops the queue", async () => {
  const f = fixture();
  f.fake("ok");
  expect(f.cli("run", "demo", "--variants", "c", "--case", "one").code).toBe(0);
  const s = store(f.root, f.runId());
  const panel = { id: id("p"), judges: [{ id: id("first"), model: "limited/judge" }] };
  const [request] = pendingGrades(s.spec().cases, s, panel, "", 1);
  const limit = spendingLimit(1);
  const executor: Parameters<typeof grade>[0] = {
    cancelled: false,
    run({ begin }) {
      begin?.();
      return Promise.reject(Error("database is locked"));
    },
    [Symbol.asyncDispose]: () => Promise.resolve(),
  };
  const lost = grade(executor, s, { ...request, reservedUsd: 0.4 }, 5, providerLimits(), limit);
  expect(await lost.catch(String)).toContain("cost isn't fully known");
  expect(limit.balance().spent).toBe(0.4);
  expect(s.attempts()).toMatchObject([{ status: "failed" }]);
});

test.each(["hold", "completed", "duplicate", "different caps", "new run"])(
  "approved resume rechecks shared state: %s",
  async (change) => {
    const f = fixture(),
      office = join(f.root, ".."),
      run = id("pending"),
      s = store(f.root, run);
    const spec = parseSpec({
      eval: "demo",
      reps: 1,
      questions: [],
      timeout: 5,
      cases: ["one", "two"].map((id) => ({ id, prompt: "answer" })),
      variants: [
        {
          id: "a",
          model: "limited/a#low",
          environment: {
            kind: "minimal",
            skills: [],
            instructions: [],
            mcps: [],
            projectConfig: "disable",
          },
        },
      ],
      cells: ["one", "two"].map((caseId) => ({ caseId, variantId: "a", rep: 1 })),
    });
    const competing = change === "different caps" || change === "new run";
    if (competing) {
      spec.cells = spec.cells.slice(0, 1);
    }
    if (change !== "new run") {
      s.create(spec);
    }
    f.fake("ok");
    const started = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const gate = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch() {
        started.resolve();
        await release.promise;
        return new Response("ok");
      },
    });
    const bin = join(office, "fake"),
      preload = join(office, "room.ts");
    if (change === "hold") {
      writeFileSync(
        preload,
        `import {mock} from "bun:test";
  mock.module(${JSON.stringify(join(import.meta.dir, "../src/adapters/signals.ts"))},()=>({parseWindow:()=>{},readGo:async()=>{await fetch("${gate.url}");return []},savedSignals:()=>[],captureWindows:()=>{},installHook:()=>{}}));`,
      );
    } else {
      writeFileSync(
        bin,
        readFileSync(bin, "utf8").replace(
          "const prompt=await Bun.stdin.text();",
          `const prompt=await Bun.stdin.text();await fetch("${gate.url}");`,
        ),
      );
    }
    const options = {
      cwd: office,
      env: {
        HOME: office,
        OFFICE_DIR: office,
        OFFICE_EVALS_OPENCODE_BIN: bin,
        PATH: process.env.PATH,
      },
    };
    const args = fixtureCommand(
      [
        process.execPath,
        join(import.meta.dir, "../src/cli.ts"),
        "run",
        ...(change === "new run"
          ? ["demo", "--variants", "a", "--case", "one"]
          : ["--resume", run]),
        "--concurrency",
        "1",
        "--budget",
        "1",
      ],
      options,
    );
    const otherArgs =
      change === "different caps" ? fixtureCommand([...args.slice(0, -3), "2"], options) : args;
    if (change === "different caps") {
      expect(otherArgs.at(-1)).not.toBe(args.at(-1));
    }
    const child = Bun.spawn(
      change === "hold" ? [process.execPath, "--preload", preload, ...args.slice(1)] : args,
      { ...options, stderr: "pipe" },
    );
    try {
      await Promise.race([started.promise, child.exited]);
      if (child.exitCode !== null) {
        throw Error(await child.stderr.text());
      }
      if (change === "hold") {
        const other = store(f.root, id("other"));
        other.create(spec);
        other.saveTrial(
          {
            ...spec.cells[0],
            outcome: {
              status: "quota_exhausted",
              provider: "limited",
              model: "limited/a#low",
              wallMs: 1,
              message: "hold",
            },
          },
          [],
        );
      } else if (change === "completed") {
        const previous = store(f.root, id("prices")).trials()[0];
        s.saveTrial({ ...spec.cells[1], outcome: previous.outcome }, []);
      } else {
        const target = change === "new run" ? listRuns(f.root).find((r) => r !== "prices") : run;
        if (!target) {
          throw Error("Missing run");
        }
        const contender =
          change === "new run"
            ? fixtureCommand(
                [
                  process.execPath,
                  join(import.meta.dir, "../src/cli.ts"),
                  "run",
                  "--resume",
                  target,
                  "--budget",
                  "2",
                ],
                options,
              )
            : otherArgs;
        const second = Bun.spawnSync(contender, { ...options, timeout: 1500 });
        expect(second.stderr.toString()).toContain("already running");
        expect(second.exitCode).toBe(6);
        expect(second.stderr.toString()).toContain(args.at(-1) ?? "missing");
        expect(second.stderr.toString()).toContain(target);
        expect(listJobs(f.root).running).toHaveLength(1);
      }
      release.resolve();
      const code = await child.exited;
      expect(code, await child.stderr.text()).toBe(change === "hold" ? 3 : 0);
      if (change === "hold") {
        expect(s.trials()).toEqual([]);
      } else if (competing) {
        expect(f.calls()).toEqual(["limited/a#low"]);
        const jobs = listJobs(f.root);
        expect(jobs.recent).toHaveLength(1);
        expect(jobs.recent).toMatchObject([{ planId: args.at(-1), spentUsd: 0.01 }]);
        expect(jobs.running).toHaveLength(0);
        expect(store(f.root, jobs.recent[0].runIds[0]).trials()).toHaveLength(1);
      } else {
        expect(f.calls()).toHaveLength(change === "completed" ? 1 : 2);
        expect(s.trials()).toHaveLength(2);
      }
    } finally {
      release.resolve();
      await child.exited;
      await gate.stop(true);
    }
  },
);
