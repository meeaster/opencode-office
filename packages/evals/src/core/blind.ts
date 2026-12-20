import { packetDigest, reviewDigest, sha256 } from "./identity.ts";
import type { Case } from "./types.ts";
import { exclusion, judgeKey } from "./votes.ts";
import type { Expectation, Rubric, GradePlan, GradeRecord, Panel } from "./types.ts";
function blindKey(expect?: Expectation): Expectation | undefined {
  if (!expect) {
    return undefined;
  }
  const acceptable = expect.acceptable?.length
    ? expect.acceptable.map(({ id, description, why }) => ({ id, description, why }))
    : undefined;
  return expect.kind === "clean"
    ? { kind: expect.kind, acceptable }
    : {
        kind: expect.kind,
        defects: expect.defects.map(({ id, description }) => ({ id, description })),
        acceptable,
      };
}
export function answerKeyVersion(expect?: Expectation) {
  return new Bun.CryptoHasher("sha256")
    .update(JSON.stringify(blindKey(expect) ?? null))
    .digest("hex");
}
export const creditRule =
  "Give additional content credit only when it is useful and supported. Length or thoroughness alone earns nothing. Reward more real defects caught, fewer false alarms and clearer actionable fixes.";
const ordinary = "ordinary-v2:" + creditRule;
export function judgeRevision(revision: string) {
  return "judge-no-tools-v1:" + revision;
}
export function promptVersion(rubric?: Rubric, revision = judgeRevision(ordinary)) {
  return new Bun.CryptoHasher("sha256")
    .update(JSON.stringify([revision, rubric?.criteria, rubric?.notes]))
    .digest("hex");
}
export function shuffleSeed(model: string, draw: number) {
  if (!Number.isSafeInteger(draw)) {
    throw Error("Invalid draw");
  }
  return new Bun.CryptoHasher("sha256")
    .update(JSON.stringify([model, draw]))
    .digest()
    .readUInt32BE(0);
}
export function buildBlindBundles(
  trials: ReadonlyArray<{ trialKey: string; output: string; diff?: string }>,
  rubric: Rubric | undefined,
  processRef: string,
  seed: number,
  expect?: Expectation,
) {
  const order = [...trials].sort((a, b) => a.trialKey.localeCompare(b.trialKey));
  let state = seed;
  for (let i = order.length - 1; i > 0; i--) {
    state = (state + 0x6d_2b_79_f5) | 0;
    let n = Math.imul(state ^ (state >>> 15), 1 | state);
    n ^= n + Math.imul(n ^ (n >>> 7), 61 | n);
    const j = Math.floor((((n ^ (n >>> 14)) >>> 0) / 4_294_967_296) * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  const unblind: Record<string, string> = {};
  const candidates = order.map(({ trialKey, output, diff }, i) => {
    let suffix = "";
    for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) {
      suffix = String.fromCharCode(65 + ((n - 1) % 26)) + suffix;
    }
    const label = `Candidate ${suffix}`;
    unblind[label] = trialKey;
    return { label, output, diff };
  });
  return { bundle: { expect: blindKey(expect), rubric, processRef, candidates }, unblind };
}

export function gradeKey(g: GradePlan) {
  return JSON.stringify([
    judgeKey(g.judge),
    g.answerKeyVersion,
    g.promptVersion,
    g.processRef,
    g.packetDigest,
    g.seed,
    Object.entries(g.unblind).sort(([a], [b]) => a.localeCompare(b)),
  ]);
}

export function* planGrades(
  candidates: Parameters<typeof buildBlindBundles>[0],
  task: Case,
  panel: Panel,
  processRef: string,
  seed: number,
  history: ReadonlyArray<GradeRecord>,
  reviews: ReadonlyMap<string, string> = new Map(
    candidates.map((c) => [c.trialKey, reviewDigest(c)]),
  ),
) {
  const { rubric, expect } = task;
  const seen = new Set<string>();
  for (const judge of panel.judges) {
    const target = {
      judge,
      processRef: sha256(processRef),
      answerKeyVersion: answerKeyVersion(expect),
      promptVersion: promptVersion(rubric),
    };
    const done = new Set(
      history.flatMap((g) =>
        g.draw === seed &&
        !exclusion(g, { ...target, packetDigest: packetDigest(task, g.unblind, reviews, target) })
          ? g.scores.map((score) => score.trialKey)
          : [],
      ),
    );
    const pending = candidates.filter((c) => !done.has(c.trialKey));
    if (!pending.length) {
      continue;
    }
    const keys = JSON.stringify(pending.map((c) => c.trialKey).sort());
    // Replays use the recorded permutation, including on a corrected answer key.
    const recorded = history.find(
      (g) =>
        judgeKey(g.judge) === judgeKey(judge) &&
        g.draw === seed &&
        JSON.stringify(Object.values(g.unblind).sort()) === keys,
    );
    const effectiveSeed = recorded?.seed ?? shuffleSeed(judge.model, seed);
    if (seen.has(judgeKey(judge))) {
      continue;
    }
    seen.add(judgeKey(judge));
    const { bundle, unblind } = buildBlindBundles(
      pending,
      rubric,
      processRef,
      effectiveSeed,
      expect,
    );
    const plan = {
      ...target,
      packetDigest: packetDigest(
        task,
        unblind,
        new Map(pending.map((c) => [c.trialKey, reviewDigest(c)])),
        target,
      ),
      draw: seed,
      panel: panel.id,
      seed: effectiveSeed,
      unblind,
    };
    yield { plan, bundle };
  }
}
