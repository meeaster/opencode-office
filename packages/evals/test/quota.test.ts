import { answerKeyVersion, promptVersion } from "../src/core/blind.ts";
import { expect, test, afterEach } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { quotaSignal } from "../src/adapters/opencode.ts";
import { providerLimits } from "../src/core/quota.ts";
import { listJobs, listRuns, store, loadRuns } from "../src/adapters/store.ts";
import { planMatrix } from "../src/core/matrix.ts";
import { id, parseTrial, parseGrade } from "../src/core/parse.ts";
import { aggregateRun, formatMarkdownReport } from "../src/core/report.ts";
import { audit, formatAuditMarkdown } from "../src/core/audit.ts";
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
  expect(quotaSignal("stdout", JSON.stringify(retry))).toBe("HTTP 429");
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

test("planning stops the affected provider only; resume keeps recorded failures and reopens quota cells", () => {
  const limits = providerLimits();
  limits.block("demo/a#low");
  expect(limits.skip("demo/b#high")).toBe(true);
  expect(limits.skip("other/a#low")).toBe(false);
  expect(providerLimits().skip("demo/a#low")).toBe(false);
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
      { ...second, outcome: { status: "failed", wallMs: 1, exitCode: 1, stderrTail: "" } },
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
      processRef: "",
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
  for (const dir of ["suites/demo/cases", "variants", "panels"]) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  for (const name of ["one", "two"]) {
    writeFileSync(join(root, `suites/demo/cases/${name}.yaml`), `id: ${name}\nprompt: answer`);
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
  function fake(mode: "retry" | "stderr" | "ok") {
    writeFileSync(
      bin,
      `#!/usr/bin/env bun
import {appendFileSync} from "node:fs";
const model=process.argv[process.argv.indexOf("--model")+1],mode=${JSON.stringify(mode)};
const prompt=await Bun.stdin.text();
appendFileSync(${JSON.stringify(log)},model+"\\n");
if(model.startsWith("limited/") && mode==="retry"){
  process.stdout.write('{"type":"retry","sessionID":"ses_example","attempt":2,"error":{"type":"provider.');
  setTimeout(()=>console.log('rate-limit","status":429,"message":"private detail"}}'),5);
  setTimeout(()=>appendFileSync(${JSON.stringify(log)},"RETRIED\\n"),1200);
}else if(model.startsWith("limited/") && mode==="stderr"){
  console.error("HTTP 402 private detail");
  process.exitCode=1;
}else{
  const text=prompt==="answer"?"quota is a word":JSON.stringify(JSON.parse(prompt.split("\\n")[1]).candidates.map(({label})=>({label,score:8,reason:"ok"})));
  console.log(JSON.stringify({type:"text",sessionID:"ses_example",part:{text}}));
}`,
    );
    chmodSync(bin, 0o700);
  }
  function cli(...args: Array<string>) {
    const child = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "--config=/dev/null",
        join(import.meta.dir, "../src/cli.ts"),
        ...args,
      ],
      {
        cwd: office,
        env: {
          PATH: process.env.PATH,
          HOME: office,
          OFFICE_DIR: office,
          OFFICE_EVALS_OPENCODE_BIN: bin,
        },
      },
    );
    return { code: child.exitCode, err: child.stderr.toString(), out: child.stdout.toString() };
  }
  function calls() {
    const result = readFileSync(log, "utf8").trim().split("\n");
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

test("run interrupts a pending retry, preserves independent work, records quota and resumes only pending cells", async () => {
  const f = fixture();
  f.fake("retry");
  const result = f.cli("run", "demo", "--variants", "a,b,c");
  expect(result.code).toBe(3);
  expect(result.err).toContain("provider limited, model limited/a#low; skipped 3 cells");
  expect(f.calls()).toEqual(["limited/a#low", "independent/c", "independent/c"]);
  const run = f.runId(),
    s = store(f.root, run);
  const report = aggregateRun(s.trials(), s.checks(), s.grades());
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
  expect(f.cli("run", "--resume", run).code).toBe(0);
  expect(f.calls()).toEqual(["limited/a#low", "limited/b", "limited/a#low", "limited/b"]);
  expect(s.trials().filter((t) => t.outcome.status === "completed")).toHaveLength(6);
});

test("judge stderr quota marks a whole bundle without scores; same seed replaces it and preserves other votes", async () => {
  const f = fixture();
  f.fake("ok");
  expect(f.cli("run", "demo", "--variants", "a,c").code).toBe(0);
  f.calls();
  f.fake("stderr");
  const run = f.runId(),
    s = store(f.root, run);
  const args = ["grade", run, "--panel", "p"];
  const result = f.cli(...args);
  expect(result.code).toBe(3);
  expect(listJobs(f.root).recent[0]).toMatchObject({
    kind: "grade",
    runIds: [run],
    panel: "p",
    state: "quota_exhausted",
    votes: { planned: 6, done: 2, running: [] },
  });
  expect(result.err).toContain("provider limited, model limited/judge; skipped 6 votes");
  expect(f.calls()).toEqual(["limited/judge", "independent/judge", "independent/judge"]);
  const grades = s.grades();
  expect(grades).toHaveLength(3);
  expect(grades.find((g) => g.status === "quota_exhausted")).toMatchObject({
    provider: "limited",
    message: "HTTP 402",
    scores: [],
  });
  expect(audit(loadRuns(f.root, [run])).judges).toMatchObject([
    { model: "independent/judge", votes: 4 },
  ]);
  await reports(f.root, run, {
    quotaExhausted: 0,
    quotaExhaustedGrades: 1,
    quotaExhaustedVotes: 2,
  });
  f.fake("ok");
  expect(f.cli(...args).code).toBe(0);
  expect(f.calls()).toEqual(["limited/judge", "limited/other", "limited/judge", "limited/other"]);
  expect(s.grades()).toHaveLength(6);
  expect(s.grades().flatMap((g) => g.scores)).toHaveLength(12);
  expect(f.cli(...args).out).toContain("Recorded 0 grades");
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
 await Bun.stdin.text();
 await fetch("${gate.url}");
 console.log(JSON.stringify({type:"text",sessionID:"ses_bad",part:{text:"private malformed response"}}));`,
  );
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "--config=/dev/null",
      join(import.meta.dir, "../src/cli.ts"),
      "grade",
      run,
      "--panel",
      "p",
    ],
    {
      cwd: office,
      env: {
        HOME: office,
        OFFICE_DIR: office,
        OFFICE_EVALS_OPENCODE_BIN: bin,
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
        suite: "demo",
        votes: { planned: 3, done: 0, running: [{ case: "one", judge: "first" }] },
      },
    ]);
    release.resolve();
    expect(await child.exited).toBe(1);
    const jobs = listJobs(f.root);
    expect(jobs.running).toHaveLength(0);
    expect(jobs.recent[0]).toMatchObject({ state: "failed", votes: { running: [], done: 0 } });
    expect(JSON.stringify(jobs)).not.toContain("private malformed");
  } finally {
    release.resolve();
    await gate.stop(true);
    await child.exited;
  }
});
