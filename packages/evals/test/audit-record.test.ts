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
        ordinary: 2,
        pairs: 3,
        branch: "main",
        commit: "abcdef1",
        questionDigest: "a".repeat(64),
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
  function propose(key: string, usd: number | null, votes = 1, reviews = 0) {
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
      retirement: { votes, reviews, usd },
    });
  }
  function apply(key: string, date: string, gate: unknown) {
    send("decide", key, {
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
          recheck: null,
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
const passed = { result: "passed", evidence: "paired holdout report 2" };
test("retirement is guarded across audits, including reviews alone and after a revert", () => {
  using f = fixture();
  f.create("one");
  f.propose("one", null);
  expect(() => f.apply("one", "2026-01-31", passed)).toThrow("cost required");
  f.propose("one", 3.01);
  expect(() => f.apply("one", "2026-01-31", passed)).toThrow("maximum");
  f.propose("one", 3);
  expect(() => f.apply("one", "2026-01-31", null)).toThrow("passing reference");
  expect(() => f.apply("one", "2026-01-31", { ...passed, result: "failed" })).toThrow(
    "must have passed",
  );
  expect(() => f.apply("one", "2026-02-30", passed)).toThrow("calendar");
  f.apply("one", "2026-01-31", passed);
  expect(() => f.propose("one", 0, 0)).toThrow("already decided");
  f.send("finish", "one", { outcome: "Done" });
  f.send("recheck", "one", {
    id: "A",
    recheck: { date: "2026-02-04", result: "reverted", evidence: "Errors increased" },
  });
  f.create("two");
  f.propose("two", 0, 0, 1);
  expect(() => f.apply("two", "2026-01-01", passed)).toThrow("limit reached");
  expect(readAudits(f.root).find((a) => a.id === "two")?.proposals[0].disposition).toBeNull();
  f.apply("two", "2026-02-01", passed);
  f.create("three");
  f.propose("three", 0, 0);
  f.apply("three", "2026-02-01", null);
  expect(statSync(join(f.root, "audits/one.json")).mode & 0o777).toBe(0o600);
  expect(readdirSync(f.root).sort()).toEqual(["audits", "input"]);
});
test("CLI and read-only views agree on the ledger and its change log", async () => {
  using f = fixture();
  f.create("trial");
  f.propose("trial", 0, 0);
  expect(() => f.send("finish", "trial", { outcome: "Done" })).toThrow("Missing disposition");
  f.apply("trial", "2026-01-12", null);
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
