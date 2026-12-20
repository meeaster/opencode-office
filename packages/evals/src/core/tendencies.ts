import type { PairRecord } from "./pairs.ts";
import type { Vote } from "./votes.ts";

type Review = {
  model: string;
  characters?: number;
  votes: Array<Vote>;
  judges: Array<{ judge: string; score: number }>;
};
type PairVote = Extract<PairRecord, { status: "completed" }>;

function rate(values: Array<boolean>) {
  const n = values.length,
    yes = values.filter(Boolean).length;
  return { yes, n, rate: n ? yes / n : null };
}
function correlation(points: Array<{ x: number; y: number }>) {
  const n = points.length;
  if (n < 2) {
    return { n, r: null };
  }
  const mx = points.reduce((sum, p) => sum + p.x, 0) / n;
  const my = points.reduce((sum, p) => sum + p.y, 0) / n;
  let xx = 0,
    yy = 0,
    xy = 0;
  for (const { x, y } of points) {
    xx += (x - mx) ** 2;
    yy += (y - my) ** 2;
    xy += (x - mx) * (y - my);
  }
  return { n, r: xx && yy ? xy / Math.sqrt(xx * yy) : null };
}
// Require agreement on the exact defect IDs at the comparison's key revision.
function coverage(review: Review | undefined, version: string) {
  const sets = new Set(
    review?.votes.flatMap((v) =>
      v.grade.answerKeyVersion === version && v.score.defects
        ? [
            v.score.defects
              .filter((d) => d.found)
              .map((d) => d.id)
              .sort()
              .join("\n"),
          ]
        : [],
    ),
  );
  if (sets.size !== 1) {
    return null;
  }
  const [ids] = sets;
  return { ids, n: ids ? ids.split("\n").length : 0 };
}
function choice(v: PairVote) {
  return v.result.preference === "none" ? null : v.unblind[v.result.preference];
}
function comparison(v: PairVote) {
  return JSON.stringify([
    Object.values(v.unblind).sort(),
    v.draw,
    v.promptVersion,
    v.answerKeyVersion,
    v.processRef,
  ]);
}
export function tendencies(
  reviews: Map<string, Review>,
  pairs: Array<PairVote>,
  family: (model: string) => string,
) {
  const groups = Map.groupBy(pairs, comparison);
  const judges = Map.groupBy(pairs, (v) => v.judge.model);
  return (model: string) => {
    const scores = [...reviews.values()].flatMap((r) => {
      const score = r.judges.find((j) => j.judge === model)?.score;
      return score !== undefined && r.characters !== undefined
        ? [{ x: r.characters, y: score }]
        : [];
    });
    const peers = new Map<string, Array<boolean>>();
    const majority: Array<boolean> = [],
      own: Array<boolean> = [];
    const rows = (judges.get(model) ?? []).map((v) => {
      const picked = choice(v);
      const others = (groups.get(comparison(v)) ?? []).filter((o) => o.judge.model !== model);
      const ballots: Array<string | null> = [];
      for (const [peer, records] of Map.groupBy(others, (o) => o.judge.model)) {
        const answers = new Set(records.map(choice));
        if (answers.size !== 1) {
          continue;
        }
        const [answer] = answers;
        ballots.push(answer);
        const matches = peers.get(peer) ?? [];
        matches.push(picked === answer);
        peers.set(peer, matches);
      }
      if (ballots.length >= 2) {
        for (const [answer, votes] of Map.groupBy(ballots, (a) => a)) {
          if (votes.length > ballots.length / 2) {
            majority.push(picked === answer);
          }
        }
      }
      const { A, B } = v.unblind,
        a = reviews.get(A),
        b = reviews.get(B);
      if (a && b && picked) {
        const left = family(a.model) === family(model),
          right = family(b.model) === family(model);
        if (left !== right) {
          own.push(picked === (left ? A : B));
        }
      }
      const ca = coverage(a, v.answerKeyVersion),
        cb = coverage(b, v.answerKeyVersion);
      const split =
        !ca || !cb
          ? "unknown"
          : ca.ids === cb.ids
            ? "same"
            : ca.n !== cb.n
              ? "unequal"
              : "differentSets";
      const length =
        a?.characters !== undefined && b?.characters !== undefined
          ? a.characters - b.characters
          : 0;
      const findings = v.result.differences.reduce((n, d) => n + (d.presentIn === "A" ? 1 : -1), 0);
      const prefers = (delta: number) => (picked && delta ? [picked === (delta > 0 ? A : B)] : []);
      return {
        split,
        abstain: picked === null,
        longer: prefers(length),
        moreAnnotated: prefers(findings),
        moreDefects: prefers(ca && cb ? ca.n - cb.n : 0),
      };
    });
    function tilt(subset: typeof rows) {
      return {
        votes: subset.length,
        longer: rate(subset.flatMap((v) => v.longer)),
        moreAnnotated: rate(subset.flatMap((v) => v.moreAnnotated)),
      };
    }
    return {
      scoreLength: correlation(scores),
      ...tilt(rows),
      sameDefects: tilt(rows.filter((v) => v.split === "same")),
      unequalDefects: tilt(rows.filter((v) => v.split === "unequal")),
      unknownDefects: rows.filter((v) => v.split === "unknown").length,
      differentSets: rows.filter((v) => v.split === "differentSets").length,
      moreDefects: rate(rows.flatMap((v) => v.moreDefects)),
      ownFamily: rate(own),
      abstention: rate(rows.map((v) => v.abstain)),
      majority: rate(majority),
      agreement: [...peers].map(([peer, matches]) => ({ model: peer, ...rate(matches) })),
    };
  };
}
