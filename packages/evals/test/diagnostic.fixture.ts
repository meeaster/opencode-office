import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { questionInputs } from "../src/adapters/questions.ts";
import { loadRuns, store } from "../src/adapters/store.ts";
import { listwiseMatches, listwiseRequest } from "../src/core/listwise.ts";
import { trialKey } from "../src/core/matrix.ts";
import { summarizeSessionTree } from "../src/core/metrics.ts";
import { comparisonPlan, parsePairResponse } from "../src/core/pairs.ts";
import { id, parsePanel, parseSpec } from "../src/core/parse.ts";
import { matchups, pairJudges } from "../src/core/quality.ts";
import { select } from "../src/core/questions.ts";

const output = (key: string) => `Review ${key}: Check the free shipping threshold.`;

export function diagnosticFixture() {
  const office = mkdtempSync(join(tmpdir(), "diagnostic-"));
  const officeDir = join(office, "snapshot");
  const config = { officeDir, question: "best", diagnostic: "extra" };
  const root = join(office, "evals");
  const snapshot = join(officeDir, "evals");
  const panel = parsePanel({
    id: "peers",
    judges: [
      { id: "independent", model: "demo/glm-example#medium" },
      { id: "first", model: "demo/gpt-example#high" },
      { id: "second", model: "demo/claude-example#medium" },
    ],
  });
  const variants = ["gpt-alpha", "gpt-beta", "claude-gamma"].map((name, i) => ({
    id: ["a", "b", "c"][i],
    model: `demo/${name}#high`,
    environment: { kind: "personal" },
  }));
  const spec = parseSpec({
    questions: [],
    cells: variants.map((v) => ({ caseId: "units", variantId: v.id, rep: 1 })),
    eval: "demo",
    reps: 1,
    timeout: 10,
    cases: [{ id: "units", prompt: "Private task prompt", source: "Private source" }],
    variants,
  });
  const doc = `---
id: best
title: Which reviewer should I use?
area: demo
purpose: choose
decision: Choose a reviewer
selector: {eval: demo, cases: all, variants: [a,b,c], panel: peers}
compare: {by: model}
judgePolicy: cross-family
ruleVersion: 2
quality: {panel: peers, minShare: 0.7}
measures: [score]
settle:
  minCases: 1
  minReps: 1
  criteria:
    - {id: ab, kind: preference, arm: a, against: b, text: A against B}
    - {id: ca, kind: preference, arm: c, against: a, text: C against A}
    - {id: bc, kind: preference, arm: b, against: c, text: B against C}
---
`;
  for (const dir of ["definitions/demo/cases", "variants", "questions", "panels"]) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  writeFileSync(join(root, "questions/best.md"), doc);
  writeFileSync(join(root, "panels/peers.yaml"), JSON.stringify(panel));
  writeFileSync(join(root, "definitions/demo/cases/units.yaml"), JSON.stringify(spec.cases[0]));
  const run = id("saved");
  const saved = store(root, run);
  saved.create(spec);
  const metrics = summarizeSessionTree([], {});
  for (const cell of spec.cells) {
    const key = trialKey(cell);
    saved.saveTrial(
      {
        ...cell,
        outcome: {
          status: "completed",
          metrics,
          sessionId: "review",
          wallMs: 12,
          outputPath: saved.artifact(key, "output", output(cell.variantId)),
        },
      },
      [],
    );
  }
  for (const v of spec.variants) {
    writeFileSync(join(root, `variants/${v.id}.yaml`), JSON.stringify(v));
  }
  const [
    {
      catalog,
      questions: [q],
    },
  ] = questionInputs(root, [id(config.question)]);
  const all = { ...q, judgePolicy: "all" as const };
  const rows = select(q, loadRuns(root, [run]), catalog);
  const extra = store(snapshot, run);
  for (const diagnostic of [false, true]) {
    if (diagnostic) {
      cpSync(root, snapshot, { recursive: true });
      writeFileSync(
        join(snapshot, "questions/extra.md"),
        doc.replace("id: best", "id: extra").replace("cross-family", "all"),
      );
    }
    for (const { pairs, rule } of matchups(all, rows, catalog)) {
      for (const { pair, judges } of pairs) {
        const official = pairJudges(q, panel, [pair.left.model, pair.right.model]);
        for (const judge of judges) {
          if (diagnostic === official.some((j) => j.id === judge.id)) {
            continue;
          }
          const plan = comparisonPlan(pair, judge, panel.id, "", 1);
          const tie = rule.id === "ab";
          (diagnostic ? extra : saved).savePair({
            ...plan,
            createdAt: Date.now(),
            status: "completed",
            voteId: `${rule.id}-${judge.id}`,
            sessionId: "private-pair-session",
            metrics,
            wallMs: 10,
            result: parsePairResponse({
              winner: tie ? "none" : "A",
              summary: tie
                ? "Both reviews identify the boundary."
                : "A explains why the fee is wrong at exactly 50.",
              differences: [],
            }),
          });
        }
      }
    }
  }
  const { pending } = listwiseMatches(all, rows, catalog, loadRuns(snapshot, [run]));
  for (const target of pending.filter((t) => t.plan.judge.id !== "independent")) {
    const { plan, listwise } = listwiseRequest(target, (r) => ({
      output: output(r.trial.variantId),
    }));
    extra.saveListwise({
      ...plan,
      ...listwise,
      status: "completed",
      sessionId: "private-ranking-session",
      metrics,
      wallMs: 17,
      result: {
        tiers: [["Candidate A", "Candidate B"], ["Candidate C"]],
        reason:
          "Candidate A and Candidate B both give a failing example. Candidate C only suggests a test.",
      },
    });
  }
  return { office, root, snapshot, config };
}

if (import.meta.main) {
  const { office, config } = diagnosticFixture();
  process.stdout.write(
    `export OFFICE_DIR='${office}' OFFICE_EVALS_DIAGNOSTIC='${JSON.stringify(config)}'\n`,
  );
}
