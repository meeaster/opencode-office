import type { Expectation, Rubric, GradePlan, Panel } from "./types.ts";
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
export function versionedGrade<T extends GradePlan>(grade: T, original?: Expectation) {
  return { ...grade, answerKeyVersion: grade.answerKeyVersion ?? answerKeyVersion(original) };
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

export function gradeKey({ answerKeyVersion, panel, judge, seed, processRef, unblind }: GradePlan) {
  const parts = [panel, judge.id, judge.model, judge.agent, seed, processRef, unblind];
  if (answerKeyVersion) {
    parts.push(answerKeyVersion);
  }
  return JSON.stringify(parts);
}

export function* planGrades(
  candidates: Parameters<typeof buildBlindBundles>[0],
  rubric: Rubric | undefined,
  panel: Panel,
  processRef: string,
  seed: number,
  completed: ReadonlySet<string>,
  expect?: Expectation,
) {
  for (const [index, judge] of panel.judges.entries()) {
    const { bundle, unblind } = buildBlindBundles(
      candidates,
      rubric,
      processRef,
      seed + index,
      expect,
    );
    const plan = versionedGrade(
      { panel: panel.id, judge, seed: seed + index, processRef, unblind },
      expect,
    );
    if (!completed.has(gradeKey(plan))) {
      yield { plan, bundle };
    }
  }
}
