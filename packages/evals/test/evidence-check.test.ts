import { test, expect } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { atomic, store } from "../src/adapters/store.ts";
import { auditCommand } from "../src/adapters/audits.ts";
import { evidenceCheck, recordRules } from "../src/adapters/evidence.ts";
import { questionDetails } from "../src/adapters/questions.ts";
import { startEvalServer } from "../src/adapters/server.ts";
import { comparisonPlan, digest, pairVerdict } from "../src/core/pairs.ts";
import { id, parseSpec, parsePanel } from "../src/core/parse.ts";
import { summarizeSessionTree } from "../src/core/metrics.ts";
import { trialKey } from "../src/core/matrix.ts";
import { select } from "../src/core/questions.ts";

type Library = ReturnType<typeof library>;
function library(single = false) {
  const officeDir = mkdtempSync(join(tmpdir(), "evidence-")),
    root = join(officeDir, "evals");
  const spec = parseSpec({
    questions: [],
    eval: "demo",
    reps: 1,
    timeout: 5,
    cells: [],
    cases: [
      "upstream-clone-lock",
      "github-zizmor-offline",
      "third",
      "fourth",
      ...(single ? ["fifth", "sixth", "seventh", "eighth"] : []),
    ].map((name) => ({ id: name, prompt: "inspect", expect: { kind: "clean" } })),
    variants: ["new", "none"].map((skill) => ({
      id: skill,
      axes: { skill },
      model: "local/model",
      environment: { kind: "personal" },
    })),
  });
  const panel = parsePanel({
    id: "panel",
    judges: [
      { id: "j", model: "local/judge" },
      { id: "other", model: "local/other" },
    ],
  });
  function roster(remove = false, keepVotes = false) {
    const [first, ...rest] = panel.judges;
    atomic(
      join(root, "panels/panel.yaml"),
      JSON.stringify({
        ...panel,
        judges: remove ? rest : panel.judges,
        alsoCount: keepVotes ? [first] : undefined,
      }),
    );
  }
  function edit(index: number, prompt = "inspect", rubric?: string) {
    const c = spec.cases[index];
    atomic(
      join(root, "definitions/demo/cases", c.id + ".yaml"),
      JSON.stringify({ ...c, prompt, rubric: rubric ? { criteria: [rubric] } : undefined }),
    );
  }
  function selector(drop = false) {
    const q = {
      id: "worth-it",
      title: "Worth it?",
      area: "review",
      purpose: "choose",
      decision: "Select",
      ruleVersion: 1,
      selector: {
        eval: "demo",
        cases: drop ? spec.cases.slice(1).map((c) => c.id) : "all",
        variants: ["new", "none"],
        panel: "panel",
      },
      compare: { by: "skill" },
      measures: ["score"],
      quality: { panel: "panel", minShare: 0.7 },
      settle: {
        minCases: 1,
        minReps: 1,
        criteria: [
          {
            id: "skill",
            kind: "preference",
            text: "Winner",
            model: "local/model",
            arm: "new",
            against: "none",
          },
        ],
      },
    };
    atomic(join(root, "questions/worth-it.md"), "---\n" + JSON.stringify(q) + "\n---\n");
  }
  roster();
  selector();
  for (const [i] of spec.cases.entries()) {
    edit(i);
  }
  for (const v of spec.variants) {
    atomic(join(root, "variants", v.id + ".yaml"), JSON.stringify(v));
  }
  const storage = store(root, id("run"));
  const metrics = summarizeSessionTree([], {});
  function reviews(limit = 8) {
    storage.create(spec);
    let n = 0;
    for (const task of spec.cases) {
      for (const v of spec.variants.slice(0, single ? 1 : 2)) {
        if (n++ >= limit) {
          return;
        }
        const cell = { variantId: v.id, caseId: task.id, rep: 1 };
        storage.saveTrial(
          {
            ...cell,
            outcome: {
              status: "completed",
              sessionId: "s",
              wallMs: 1,
              metrics,
              outputPath: storage.artifact(trialKey(cell), "output", v.id),
            },
          },
          [],
        );
      }
    }
  }
  function pairs(counts: Array<number>, seat = 0, rubric?: string) {
    const cases = spec.cases.map((c) => ({
      ...c,
      rubric: rubric ? { criteria: [rubric] } : undefined,
    }));
    const q = questionDetails(root)[0].question;
    const rows = select(
      q,
      [{ runId: id("run"), spec, trials: storage.trials(), grades: [], checks: [] }],
      { cases, variants: spec.variants, panels: [panel] },
    );
    for (const [i, n] of counts.entries()) {
      const [left, right] = rows.filter((row) => row.task.id === spec.cases[i].id);
      for (let draw = 1; draw <= n; draw++) {
        const plan = comparisonPlan({ left, right }, panel.judges[seat], panel.id, "", draw);
        storage.savePair({
          ...plan,
          voteId: crypto.randomUUID(),
          status: "completed",
          createdAt: Date.now(),
          sessionId: "s",
          wallMs: 1,
          metrics,
          result: pairVerdict({
            preference: "none",
            reasons: "tie",
            differences: [],
            falseAlarmIndexes: [],
            whatsDifferent: "same",
          }),
        });
      }
    }
  }
  function send(action: string, input: unknown) {
    const file = join(officeDir, "input");
    atomic(file, JSON.stringify(input));
    auditCommand(root, action, "fresh", file, "json");
  }
  function fresh() {
    send("create", {
      id: "fresh",
      date: "2026-01-01",
      scope: "Review",
      manifest: { branch: "main", commit: "123abcd" },
      participants: ["auditor", "checker", "challenger"].map((role) => ({
        id: role,
        role,
        model: `example/${role}#high`,
        tokens: 1,
        usd: 0,
      })),
      baseline: null,
    });
    send("propose", {
      id: "A",
      kind: "fix",
      area: "cases",
      title: "Edit",
      summary: "Fix",
      raisedBy: ["auditor"],
      check: "verified",
      citations: [{ kind: "case", id: "third" }],
      evidence: [],
      challenger: "Check",
      retirement: { votes: 0, reviews: 0 },
    });
  }
  function blocked() {
    for (const action of ["decide", "backfill"]) {
      expect(() =>
        send(action, {
          id: "A",
          disposition: {
            status: "applied",
            reason: "Fix",
            change: {
              commits: [],
              data: "Edit",
              claim: "Better",
              date: action === "backfill" ? "2026-01-02" : undefined,
            },
          },
        }),
      ).toThrow("gate mechanism is not available yet");
    }
    expect(() => send("finish", { outcome: "Done" })).toThrow(
      "gate mechanism is not available yet",
    );
  }
  return {
    officeDir,
    root,
    edit,
    selector,
    roster,
    reviews,
    pairs,
    fresh,
    blocked,
    check: () => evidenceCheck(root),
    [Symbol.dispose]() {
      rmSync(officeDir, { recursive: true, force: true });
    },
  };
}
test("104 to 73 pair votes: a fresh audit cannot decide, backfill or finish after the prompt edit", async () => {
  using f = library();
  f.reviews();
  f.pairs([31, 73]);
  expect(evidenceCheck(f.root, "legacy").counts.pair.eligible).toBe(104);
  f.edit(0, "changed");
  f.fresh();
  f.blocked();
  expect(f.check().counts.pair.eligible).toBe(73);
  const server = startEvalServer({ officeDir: f.officeDir, port: 0 });
  try {
    const body = await (await fetch(new URL("api/audits", server.url))).json();
    expect(body).toMatchObject({
      warning: "31 votes and 2 reviews no longer count · no recorded change",
    });
  } finally {
    await server.stop(true);
  }
  f.edit(0);
  expect(f.check().warning).toBe("");
});
test("worth-it falls from 8 reviews to 7 with no grades or pair votes", () => {
  using f = library(true);
  f.reviews();
  f.fresh();
  expect(f.check().counts.review.eligible).toBe(8);
  f.edit(1, "changed");
  expect(f.check()).toMatchObject({
    counts: { review: { eligible: 7 } },
    unacknowledged: { votes: 0, reviews: 1 },
  });
  f.blocked();
});
test("an interrupted run protects every completed review without a final write", () => {
  using f = library();
  recordRules(f.root);
  f.reviews(1);
  expect(f.check().warning).toBe("");
  f.edit(0, "changed");
  expect(f.check().unacknowledged.reviews).toBe(1);
});
test("recording a selector change cannot erase the dropped reviews", () => {
  using f = library();
  expect(f.check().warning).toContain("Rules changed");
  expect(existsSync(join(f.root, "audits"))).toBe(false);
  recordRules(f.root);
  f.reviews();
  f.selector(true);
  expect(f.check().warning).toContain("Rules changed");
  recordRules(f.root);
  f.fresh();
  f.blocked();
  expect(f.check().unacknowledged.byReason).toEqual({ selector: 2 });
  f.selector();
  recordRules(f.root);
  expect(f.check().warning).toBe("");
});
test("adding evidence is clean and removing a required judge retires its votes", () => {
  using f = library();
  recordRules(f.root);
  f.reviews();
  f.pairs([2]);
  expect(f.check().warning).toBe("");
  f.roster(true);
  recordRules(f.root);
  expect(f.check().unacknowledged.byReason).toEqual({ roster: 2 });
  f.fresh();
  f.blocked();
});
test("a judge that moves from required to extra loses no votes", () => {
  using f = library();
  recordRules(f.root);
  f.reviews();
  f.pairs([2]);
  f.roster(true, true);
  recordRules(f.root);
  expect(f.check()).toMatchObject({ warning: "", counts: { pair: { eligible: 2 } } });
});
/** Records the current rules as an earlier release did for a question that said cross-family. */
function recordCrossFamily(root: string) {
  recordRules(root);
  const dir = join(root, "audits/evidence");
  const [log] = readdirSync(join(dir, "observations"));
  const { at, key } = JSON.parse(readFileSync(join(dir, "observations", log), "utf8"));
  const rules = JSON.parse(readFileSync(join(dir, "rules", key + ".json"), "utf8"));
  rules.questions[0].judgePolicy = "cross-family";
  atomic(join(dir, "rules", digest(rules) + ".json"), JSON.stringify(rules));
  atomic(join(dir, "observations", log), JSON.stringify({ at, key: digest(rules) }));
}
for (const [name, start, accept] of [
  ["the rule left out its family", (f: Library) => recordCrossFamily(f.root), () => {}],
  [
    "its judge wasn't on the panel",
    (f: Library) => {
      f.roster(true);
      recordRules(f.root);
    },
    (f: Library) => f.roster(true, true),
  ],
] as const) {
  test(`a vote that was out of date while ${name} was never lost; one that counted still is`, async () => {
    using f = library();
    start(f);
    f.reviews();
    f.pairs([1]);
    await Bun.sleep(2);
    f.edit(0, "inspect", "second rubric");
    f.pairs([1], 1, "second rubric");
    accept(f);
    expect(f.check()).toMatchObject({
      warning: "Rules changed, not yet recorded",
      unacknowledged: { votes: 0 },
    });
    await Bun.sleep(2);
    recordRules(f.root);
    expect(f.check()).toMatchObject({ warning: "", counts: { pair: { eligible: 1, prompt: 1 } } });
    // Only the vote that counted in between is lost, however often the rubric changes.
    f.edit(0, "inspect", "third rubric");
    expect(f.check().unacknowledged).toMatchObject({ votes: 1, byReason: { prompt: 1 } });
    // Back on the first rubric the old vote counts, so losing it afterwards is reported.
    f.edit(0);
    expect(f.check().counts.pair.eligible).toBe(1);
    await Bun.sleep(2);
    f.pairs([1], 1);
    f.edit(0, "inspect", "third rubric");
    expect(f.check().unacknowledged.votes).toBe(2);
  });
}
test("without proof that a vote was already out of date, it is reported", () => {
  using f = library();
  recordCrossFamily(f.root);
  f.reviews();
  f.pairs([1]);
  recordRules(f.root);
  f.edit(0, "inspect", "second rubric");
  expect(f.check().unacknowledged).toMatchObject({ votes: 1, byReason: { prompt: 1 } });
});
test("legacy acknowledgement is idempotent and a different exclusion after revert needs a gate", () => {
  using f = library();
  f.reviews();
  f.pairs([1]);
  f.edit(0, "changed");
  const first = evidenceCheck(f.root, "legacy");
  expect(first.legacy?.exclusions).toBe(3);
  const file = join(f.root, "audits/evidence/legacy.json"),
    original = readFileSync(file);
  expect(evidenceCheck(f.root, "legacy")).toEqual(first);
  f.edit(0);
  expect(f.check().warning).toBe("");
  f.edit(0, "another prompt");
  expect(f.check().unacknowledged).toMatchObject({ votes: 1, reviews: 2 });
  f.edit(0, "inspect", "new rubric");
  expect(evidenceCheck(f.root, "legacy").unacknowledged).toMatchObject({
    votes: 1,
    byReason: { prompt: 1 },
  });
  expect(readFileSync(file)).toEqual(original);
  f.fresh();
  f.blocked();
});
