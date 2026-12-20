import { judgeKey } from "./votes.ts";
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
export function previousOrdinaryVersions(rubric?: Rubric) {
  return [promptVersion(rubric, ordinary), promptVersion(rubric, "v1")];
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
    g.seed,
    Object.entries(g.unblind).sort(([a], [b]) => a.localeCompare(b)),
  ]);
}

export function* planGrades(
  candidates: Parameters<typeof buildBlindBundles>[0],
  rubric: Rubric | undefined,
  panel: Panel,
  processRef: string,
  seed: number,
  history: ReadonlyArray<GradeRecord>,
  expect?: Expectation,
) {
  const seen = new Set<string>();
  const completed = new Set(
    history.flatMap((g) => (g.status === "completed" ? [gradeKey(g)] : [])),
  );
  const keys = JSON.stringify(candidates.map((c) => c.trialKey).sort());
  for (const judge of panel.judges) {
    // Replays use the recorded permutation, including on a corrected answer key.
    const recorded = history.find(
      (g) =>
        g.judge.model === judge.model &&
        g.draw === seed &&
        JSON.stringify(Object.values(g.unblind).sort()) === keys,
    );
    const effectiveSeed = recorded?.seed ?? shuffleSeed(judge.model, seed);
    if (seen.has(judgeKey(judge))) {
      continue;
    }
    seen.add(judgeKey(judge));
    const { bundle, unblind } = buildBlindBundles(
      candidates,
      rubric,
      processRef,
      effectiveSeed,
      expect,
    );
    const plan = {
      draw: seed,
      answerKeyVersion: answerKeyVersion(expect),
      promptVersion: promptVersion(rubric),
      panel: panel.id,
      judge,
      seed: effectiveSeed,
      processRef,
      unblind,
    };
    if (
      !completed.has(gradeKey(plan)) &&
      !previousOrdinaryVersions(rubric).some((version) =>
        completed.has(gradeKey({ ...plan, promptVersion: version })),
      )
    ) {
      yield { plan, bundle };
    }
  }
}
