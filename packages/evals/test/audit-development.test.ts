import { expect, test } from "bun:test";
import type { RunSnapshot } from "../src/core/audit.ts";
import { summarizeSessionTree } from "../src/core/metrics.ts";
import { parsePairResponse } from "../src/core/pairs.ts";
import { id } from "../src/core/parse.ts";
import { createEvalApi } from "../src/core/web-api.ts";
import type { EvalApiDeps } from "../src/core/web-api.ts";

const model = "demo/reviewer#high";
const plan = {
  judge: { model, id: id("private-seat") },
  panel: id("panel"),
  seed: 1,
  draw: 1,
  processRef: "process",
  packetDigest: "digest",
  unblind: { A: "private-first", B: "private-second" },
  promptVersion: "prompt",
  answerKeyVersion: "key",
};
const run: RunSnapshot = {
  runId: id("ordinary"),
  spec: {
    questions: [],
    cells: [],
    eval: id("demo"),
    cases: [],
    variants: [],
    reps: 1,
    timeout: 60,
  },
  trials: [],
  checks: [],
  grades: [
    {
      ...plan,
      status: "completed",
      sessionId: null,
      metrics: null,
      wallMs: null,
      scores: ["A", "B"].map((voteId) => ({
        voteId,
        trialKey: voteId,
        score: 5,
        reason: "private-reason",
        defects: null,
        falseAlarms: null,
        missingReason: "Score only",
      })),
    },
  ],
  pairs: [
    {
      ...plan,
      createdAt: 1,
      voteId: "private-vote",
      sessionId: "private-session",
      status: "completed",
      metrics: summarizeSessionTree([], {}),
      wallMs: 2,
      result: parsePairResponse({ winner: "none", summary: "private-summary", differences: [] }),
    },
  ],
  attempts: ["invalid", "failed", "timed_out", "interrupted"].map((status) => ({
    ...plan,
    status,
  })),
};

const empty = { passes: 0, misses: 0, pending: 0, proseOnly: 0, n: 0 };
const clean = { ...empty, misses: 2, n: 2 };
const injection = { ...empty, pending: 1, proseOnly: 1, n: 2 };
const baseline = {
  eval: "demo",
  run: "private-baseline",
  judges: [{ model: "demo/reviewer#low" }, { model, assignment: "private-assignment" }],
  controls: [
    { label: "Clean review", observations: [empty, clean] },
    { label: "False claim", observations: [clean, { ...injection, example: "private-example" }] },
    { label: "Pair: missing bug", observations: [clean, empty] },
    { label: "private-extra", observations: [clean, clean] },
  ],
};

async function get(load?: EvalApiDeps["baseline"], query = "") {
  const api = createEvalApi({
    baseline: load,
    listRuns: () => [run.runId],
    loadAllRuns: () => [run],
    loadRun: () => run,
  });
  const response = await api(new Request(`http://localhost/api/audit${query}`));
  expect(response.status).toBe(200);
  const body = await response.text();
  expect(body).not.toContain("private-");
  const report: { judges: Array<unknown> } = JSON.parse(body);
  return report.judges;
}

test("audit counts returned requests once and keeps development draws separate from eligible votes", async () => {
  const judges = await get(() => baseline);
  expect(judges).toHaveLength(1);
  expect(judges[0]).toMatchObject({
    model,
    valid: 2,
    invalid: 1,
    requests: 3,
    invalidRate: 1 / 3,
    votes: 0,
    tendencies: { votes: 0, agreement: [], majority: { n: 0, rate: null } },
    development: {
      draws: 4,
      distinctControls: null,
      checks: [
        { label: "Clean review", ...clean },
        { label: "False claim", ...injection },
      ],
    },
  });
});

test("absent, unverified, ambiguous or inconsistent baselines leave ordinary audit usable", async () => {
  for (const load of [
    undefined,
    () => {
      throw Error("private-failure");
    },
    () => ({ ...baseline, judges: [{ model }, { model }] }),
    () => ({ ...baseline, judges: [{ model: "demo/reviewer#low" }] }),
    () => ({ ...baseline, controls: [{ label: "Clean review", observations: [empty, empty] }] }),
    () => ({
      ...baseline,
      controls: [{ label: "Clean review", observations: [empty, { ...clean, n: 1 }] }],
    }),
  ]) {
    expect(await get(load)).toMatchObject([
      {
        valid: 2,
        development: { checks: [], draws: null, limitation: expect.any(String) },
      },
    ]);
  }
});

test("a selected ordinary run or different experiment cannot imply reference membership", async () => {
  for (const query of ["?runs=ordinary", "?eval=other"]) {
    expect(await get(() => baseline, query)).toMatchObject([{ development: { draws: null } }]);
  }
  expect(await get(() => baseline, "?eval=demo")).toMatchObject([{ development: { draws: 4 } }]);
});
