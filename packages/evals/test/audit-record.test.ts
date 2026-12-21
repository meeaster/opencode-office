import { validateGate } from "../src/core/audit-gate.ts";
import { id } from "../src/core/parse.ts";
import { claimAuditLedger } from "../src/adapters/approval.ts";
import { test, expect } from "bun:test";
import { join } from "node:path";
import { mkdtempSync, rmSync, statSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { currentRoster, auditCommand, readAudits } from "../src/adapters/audits.ts";
import { createEvalApi } from "../src/core/web-api.ts";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ledger-"));
  const file = join(root, "input");
  function send(action: string, key: string, input: unknown) {
    writeFileSync(file, JSON.stringify(input));
    return auditCommand(root, action, key, file, "json");
  }
  function create(key: string) {
    send("create", key, {
      id: key,
      date: "2026-01-01",
      scope: "All",
      manifest: {
        branch: "main",
        commit: "abcdef1",
      },
      participants: ["auditor", "checker", "challenger"].map((role) => ({
        role,
        id: role,
        model: `example/${role}#high`,
        tokens: 5,
        usd: 0.01,
      })),
      baseline: null,
    });
  }
  function propose(key: string, votes = 1, reviews = 0) {
    send("propose", key, {
      id: "A",
      kind: "fix",
      area: "method",
      title: "Coverage",
      summary: "Check negative examples",
      raisedBy: ["auditor"],
      citations: [{ kind: "case", id: "demo" }],
      evidence: [],
      check: "verified",
      challenger: "Limit scope",
      retirement: { votes, reviews },
    });
  }
  function apply(key: string, date?: string, gate?: unknown, action = "decide") {
    send(action, key, {
      id: "A",
      disposition: {
        status: "applied",
        reason: "Test passed",
        change: {
          date,
          commits: ["abcdef2"],
          data: null,
          claim: "Reduce errors",
          gate,
        },
      },
    });
  }
  return {
    root,
    send,
    create,
    propose,
    apply,
    [Symbol.dispose]() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}
const registration = {
  audit: id("one"),
  proposal: id("A"),
  before: "a".repeat(64),
  after: "b".repeat(64),
  threshold: 0.1,
  registeredAt: 100,
};
const gate = {
  registration,
  split: "holdout",
  run: "paired",
  startedAt: 200,
  pairedGain: 0.12,
  result: "passed",
};
test("no hand-written gate or dev run authorizes evidence retirement", () => {
  using f = fixture();
  f.create("one");
  f.propose("one", 1);
  writeFileSync(join(f.root, "audits/paired.gate"), JSON.stringify(gate));
  for (const supplied of [{ result: "passed", evidence: "dev-only" }, gate, undefined]) {
    expect(() => f.apply("one", undefined, supplied)).toThrow("gate mechanism is not available");
  }
  expect(() => f.apply("one", "2026-01-31", undefined, "backfill")).toThrow(
    "gate mechanism is not available",
  );
  expect(readAudits(f.root)[0].proposals[0].disposition).toBeNull();
});
test("holdout gate requires the preregistered proposal, both configurations and paired gain", () => {
  expect(validateGate(gate, registration).run).toBe(id("paired"));
  for (const patch of [
    { audit: "another" },
    { proposal: "B" },
    { before: "c".repeat(64) },
    { after: "d".repeat(64) },
    { threshold: 0.01 },
  ]) {
    expect(() =>
      validateGate({ ...gate, registration: { ...registration, ...patch } }, registration),
    ).toThrow();
  }
  for (const patch of [
    { split: "dev" },
    { startedAt: 100 },
    { pairedGain: 0.09 },
    { result: "failed" },
  ]) {
    expect(() => validateGate({ ...gate, ...patch }, registration)).toThrow();
  }
});
test("normal applications use UTC and only backfill accepts a historical date", () => {
  using f = fixture();
  f.create("one");
  f.propose("one", 0);
  for (const date of ["2026-01-31", "2026-02-01"]) {
    expect(() => f.apply("one", date)).toThrow("Unexpected field: date");
  }
  const today = new Date().toISOString().slice(0, 10);
  f.apply("one");
  expect(readAudits(f.root)[0].proposals[0].disposition?.change).toMatchObject({
    date: today,
    source: "recorded",
  });
  expect(statSync(join(f.root, "audits/one.json")).mode & 0o777).toBe(0o600);
  expect(readdirSync(f.root).sort()).toEqual(["audits", "input"]);
});
test("reverting appends to a failed recheck without erasing its evidence", () => {
  using f = fixture();
  f.create("one");
  f.propose("one", 0);
  f.apply("one", "2026-01-31", undefined, "backfill");
  f.send("finish", "one", { outcome: "Done" });
  const failed = {
    date: "2026-02-01",
    result: "didn't hold" as const,
    evidence: "errors increased",
  };
  const revert = { date: "2026-02-02", result: "reverted" as const, evidence: "rollback commit" };
  f.send("recheck", "one", { id: "A", recheck: failed });
  f.send("recheck", "one", { id: "A", recheck: revert });
  expect(readAudits(f.root)[0].proposals[0].disposition?.change?.rechecks).toEqual([
    failed,
    revert,
  ]);
});
test("the live roster changes independently and effort cannot disguise a shared challenger", () => {
  using f = fixture();
  f.create("trial");
  const file = join(f.root, "audits/roster.yaml");
  const set = (model: string) =>
    writeFileSync(
      file,
      `auditors: ["demo/one#high"]\nchecker: "demo/two#low"\nchallenger: "${model}"\n`,
    );
  set("demo/one#low");
  expect(() => currentRoster(f.root)).toThrow("independent");
  set("demo/three#medium");
  expect(currentRoster(f.root).at(-1)).toEqual({
    role: "challenger",
    model: "demo/three#medium",
    displayName: "Three",
    effort: "medium",
  });
  const a = readAudits(f.root)[0];
  expect(a.participants[0].model).toBe("example/auditor#high");
  a.participants[2].model = "example/auditor#medium";
  writeFileSync(join(f.root, "audits/trial.json"), JSON.stringify(a));
  expect(() => readAudits(f.root)).toThrow("independent");
});
test("CLI and read-only views agree on the ledger and its change log", async () => {
  using f = fixture();
  f.create("trial");
  f.propose("trial", 0, 0);
  expect(() => f.send("finish", "trial", { outcome: "Done" })).toThrow("Missing disposition");
  f.apply("trial");
  f.send("finish", "trial", { outcome: "Improved coverage" });
  const api = createEvalApi({
    audits: () => readAudits(f.root),
    listRuns: () => [],
    loadRun() {
      throw Error("unexpected");
    },
    loadAllRuns: () => [],
  });
  const get = (path: string, method = "GET") =>
    api(new Request("http://localhost/api/" + path, { method }));
  expect(await (await get("audits")).json()).toEqual({
    warning: "",
    roster: [],
    audits: JSON.parse(auditCommand(f.root, "list", undefined, undefined, "json")),
  });
  expect(await (await get("audits/trial")).json()).toMatchObject({
    applied: 1,
    usd: 0.03,
    impact: { votesKept: 0, questionsNeedingEvidence: 0 },
    groups: [
      {
        title: "Applied",
        rows: [{ raisedBy: [{ displayName: "Auditor", effort: "high" }], auditorCount: 1 }],
      },
    ],
  });
  expect(await (await get("changes")).json()).toMatchObject([
    { awaiting: 1, rows: [{ claim: "Reduce errors", result: "awaiting" }] },
  ]);
  expect((await get("audits/missing")).status).toBe(404);
  expect((await get("audits", "POST")).status).toBe(405);
  expect(auditCommand(f.root, "show", "trial", undefined, "md")).toContain("Improved coverage");
});

test("a concurrent writer cannot replace an audit while the retirement check is in progress", () => {
  using f = fixture();
  f.create("first");
  {
    using _lock = claimAuditLedger(join(f.root, "audits"));
    expect(() => f.create("second")).toThrow("Another writer");
    expect(() => f.propose("first", 0, 0)).toThrow("Another writer");
    expect(readAudits(f.root)).toMatchObject([{ id: "first", proposals: [] }]);
  }
  f.send("finish", "first", { outcome: "No changes needed" });
  expect(readAudits(f.root)[0].outcome).toBe("No changes needed");
});
test("audit HTTP projections exclude session reports, private data and recheck evidence", async () => {
  using f = fixture();
  f.create("trial");
  f.propose("trial", 0);
  const p = readAudits(f.root)[0].proposals[0];
  const { disposition: _, ...proposal } = p;
  const note = "/home/example/.office/subagent-reports/ses_private/notes.md";
  for (const summary of [
    note,
    "/tmp/report",
    "session-reports/example",
    String.raw`C:\private\note`,
    "holdout answer",
    "Authorization: Bearer sample",
    "sk-" + "x".repeat(20),
  ]) {
    expect(() => f.send("propose", "trial", { ...proposal, summary })).toThrow("Unsafe public");
  }
  for (const file of [
    "../report.md",
    "/tmp/report.md",
    ".office/subagent-reports/file.md",
    "references/demo/holdout/key.md",
  ]) {
    expect(() =>
      f.send("propose", "trial", { ...proposal, citations: [{ file, line: 1 }] }),
    ).toThrow();
  }
  f.send("propose", "trial", {
    ...proposal,
    citations: [{ file: "src/check.ts", line: 17 }],
    evidence: [note],
  });
  const change = {
    date: "2026-01-02",
    commits: [],
    data: "private data",
    claim: "Detect omissions",
  };
  const apply = (claim: string) =>
    f.send("backfill", "trial", {
      id: "A",
      disposition: { status: "applied", reason: "Verified", change: { ...change, claim } },
    });
  expect(() => apply(note)).toThrow("Unsafe public");
  apply(change.claim);
  f.send("recheck", "trial", {
    id: "A",
    recheck: { date: "2026-01-04", result: "held", evidence: "private recheck" },
  });
  const api = createEvalApi({
    audits: () => readAudits(f.root),
    listRuns: () => [],
    loadRun() {
      throw Error("unexpected");
    },
    loadAllRuns: () => [],
  });
  for (const path of ["audits", "audits/trial", "changes"]) {
    const res = await api(new Request("http://localhost/api/" + path));
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).not.toMatch(/private|subagent-reports|rechecks|manifest|participants|evidence":/);
    if (path === "audits/trial") {
      expect(body).toContain("src/check.ts:17");
    }
    if (path === "changes") {
      expect(body).toContain('"result":"held"');
    }
  }
  expect(readAudits(f.root)[0].proposals[0].evidence).toEqual([note]);
});
test("an overstated claim retains the original percentage and corrected denominator", () => {
  using f = fixture();
  f.create("trial");
  f.propose("trial", 0);
  const { disposition: _, ...p } = readAudits(f.root)[0].proposals[0];
  const summary = "The auditor reported 71% by excluding 10 ties. Counting ties gives 15/31 (48%).";
  f.send("propose", "trial", { ...p, summary, check: "overstated" });
  f.send("decide", "trial", { id: "A", disposition: { status: "rejected", reason: "Keep ties" } });
  const output = auditCommand(f.root, "show", "trial", undefined, "md");
  expect(output).toContain(summary);
  expect(output).toContain("Evidence (overstated)");
});
test("invalid roster leaves audit history readable and identifies the roster", async () => {
  using f = fixture();
  f.create("trial");
  const api = createEvalApi({
    audits: () => readAudits(f.root),
    roster: () => currentRoster(f.root),
    listRuns: () => [],
    loadRun() {
      throw Error();
    },
    loadAllRuns: () => [],
  });
  const valid =
    'auditors: ["demo/one#high"]\nchecker: "demo/two#low"\nchallenger: "demo/three#low"\n';
  for (const text of ["auditors: [", valid + "private: extra", valid.replace("three", "one")]) {
    writeFileSync(join(f.root, "audits/roster.yaml"), text);
    const res = await api(new Request("http://localhost/api/audits"));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      roster: [],
      rosterError: expect.stringMatching(/roster/i),
      audits: [{ id: "trial" }],
    });
  }
});
