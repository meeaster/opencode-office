import { validateGate } from "../src/core/audit-gate.ts";
import { id } from "../src/core/parse.ts";
import { claimAuditLedger } from "../src/adapters/approval.ts";
import { test, expect } from "bun:test";
import { join } from "node:path";
import { mkdtempSync, rmSync, statSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { auditCommand, readAudits } from "../src/adapters/audits.ts";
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
        model: "example/model#high",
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
      citations: ["case:1"],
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
  expect(await (await get("audits")).json()).toEqual(
    JSON.parse(auditCommand(f.root, "list", undefined, undefined, "json")),
  );
  expect(await (await get("audits/trial")).json()).toMatchObject({
    applied: 1,
    usd: 0.03,
    groups: [{ title: "Applied", rows: [{ raised: "Model · high" }] }],
  });
  expect(await (await get("changes")).json()).toMatchObject([
    { claim: "Reduce errors", result: "Not checked yet" },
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
