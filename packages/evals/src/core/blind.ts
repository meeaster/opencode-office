import type { Expectation, Rubric, GradePlan, Panel } from "./types.ts";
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
  const key =
    expect?.kind === "defects"
      ? { ...expect, defects: expect.defects.map(({ id, description }) => ({ id, description })) }
      : expect;
  return { bundle: { expect: key, rubric, processRef, candidates }, unblind };
}

export function gradeKey({ panel, judge, seed, processRef, unblind }: GradePlan) {
  return JSON.stringify([panel, judge.id, judge.model, judge.agent, seed, processRef, unblind]);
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
    const plan = { panel: panel.id, judge, seed: seed + index, processRef, unblind };
    if (!completed.has(gradeKey(plan))) {
      yield { plan, bundle };
    }
  }
}
