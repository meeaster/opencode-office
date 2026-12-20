import { caseOrder } from "./identity.ts";
import type { RunSnapshot } from "./audit.ts";
import { judgePrices, reviewerPrices } from "./effort-pricing.ts";
import { link } from "./pairs.ts";
import { pairJudges } from "./quality.ts";
import type { qualityEvidence } from "./quality.ts";
import type { Question } from "./question-schema.ts";
import { axis, eligibleJudge, matches } from "./questions.ts";
import type { Catalog, Row } from "./questions.ts";
import type { Id, Judge } from "./types.ts";
import { judgeKey } from "./votes.ts";

type Groups = NonNullable<ReturnType<typeof qualityEvidence>>["groups"];
type Prices = Array<number | undefined>;
function estimate(
  kind: "reviews" | "pairVotes" | "ordinaryGrades" | "setup",
  text: string,
  prices: Prices,
) {
  return {
    kind,
    text,
    count: prices.length,
    billing: "unknown",
    estUsd: prices.includes(undefined) ? null : prices.reduce<number>((n, p) => n + (p ?? 0), 0),
  };
}

export function comparisonWork(
  q: Question,
  groups: Groups,
  rows: Array<Row>,
  catalog: Catalog,
  history: ReadonlyArray<RunSnapshot>,
  slots: Array<Judge>,
  cases: Set<Id>,
) {
  const { minCases, minReps } = q.settle;
  const panel = catalog.panels.find((p) => p.id === q.quality?.panel);
  if (!panel) {
    throw Error("Missing pair panel");
  }
  const review = reviewerPrices(history),
    grade = judgePrices(history);
  const gaps: Array<ReturnType<typeof estimate>> = [];
  const missingReviews = new Map<Id, number>();
  const purchased = new Set<string>();
  const optional = new Map<string, number | undefined>();
  for (const g of groups) {
    const keys = [g.armKey, g.againstKey];
    const sameModel = (model: string) => q.compare.by !== "skill" || model === g.model;
    const variants = keys.map((key) =>
      catalog.variants.find(
        (v) => matches(q, v) && axis(v, q.compare.by) === key && sameModel(v.model),
      ),
    );
    // Keep complete pairs first, then reuse the most evidence within the coverage cap.
    const used = new Set(g.pairs.flatMap((p) => [p.left, p.right]));
    const ranked = caseOrder(q.selector.eval, cases)
      .map((id) => {
        const pairs = g.pairs
          .filter((p) => p.caseId === id)
          .sort(
            (a, b) =>
              Number(b.complete) - Number(a.complete) || a.missing.length - b.missing.length,
          )
          .slice(0, minReps);
        const singles = keys.map((key) =>
          rows.filter(
            (r) => r.task.id === id && r.key === key && sameModel(r.model) && !used.has(link(r)),
          ),
        );
        const have =
          2 * pairs.length +
          singles.reduce((n, s) => n + Math.min(s.length, minReps - pairs.length), 0);
        return { id, pairs, singles, have, complete: pairs.filter((p) => p.complete).length };
      })
      .sort((a, b) => b.complete - a.complete || b.have - a.have || b.pairs.length - a.pairs.length)
      .slice(0, minCases);
    const reviews: Prices = [],
      votes: Prices = [];
    let blocked = false;
    let need = 0,
      future = 0;
    function ordinary(key: string, model: string, row?: Row) {
      for (const j of slots) {
        if (
          eligibleJudge(q, model, j.model) &&
          !row?.votes.some((v) => judgeKey(v.grade.judge) === judgeKey(j))
        ) {
          optional.set(JSON.stringify([key, judgeKey(j)]), grade(j.model, 1)?.usd);
        }
      }
    }
    for (let i = 0; i < minCases; i++) {
      const c = ranked[i];
      const task = c && catalog.cases.find((t) => t.id === c.id);
      for (const pair of c?.pairs ?? []) {
        for (const j of pair.missing) {
          votes.push(grade(j.model, 2, true)?.usd);
        }
        for (const key of [pair.left, pair.right]) {
          const row = rows.find((r) => link(r) === key);
          if (row) {
            ordinary(key, row.model, row);
          }
        }
        if (!pair.complete && !pair.missing.length) {
          blocked = true;
        }
      }
      for (let rep = c?.pairs.length ?? 0; rep < minReps; rep++) {
        future++;
        const sides = variants.map((variant, side) => ({
          variant,
          row: c?.singles[side][rep - c.pairs.length],
        }));
        const models = sides.flatMap(({ variant, row }) =>
          row ? [row.model] : variant ? [variant.model] : [],
        );
        const judges = pairJudges(q, panel, models);
        if (!judges.length || models.length !== 2) {
          blocked = true;
        } else {
          for (const j of judges) {
            votes.push(grade(j.model, 2, true)?.usd);
          }
        }
        for (const [side, { variant: v, row }] of sides.entries()) {
          if (row) {
            ordinary(link(row), row.model, row);
            continue;
          }
          need++;
          const key = JSON.stringify([c?.id ?? i, v?.id ?? keys[side], rep]);
          if (purchased.has(key)) {
            continue;
          }
          purchased.add(key);
          reviews.push(v && review(v, task)?.usd);
          if (v) {
            ordinary(key, v.model);
          }
        }
      }
    }
    missingReviews.set(g.id, need);
    if (blocked) {
      gaps.push({
        ...estimate("setup", `${g.id}: need both arms and an eligible pair judge.`, []),
        estUsd: null,
      });
    }
    if (ranked.length < minCases) {
      gaps.push({
        ...estimate("setup", `${g.id}: define ${minCases - ranked.length} more cases.`, []),
        estUsd: null,
      });
    }
    if (reviews.length) {
      gaps.push(estimate("reviews", `${g.id}: need ${reviews.length} more reviews.`, reviews));
    }
    if (votes.length) {
      gaps.push(
        estimate(
          "pairVotes",
          `${g.id}: ${votes.length} missing pair vote${votes.length === 1 ? "" : "s"}${future ? ` including ${future} future pairs` : ""}.`,
          votes,
        ),
      );
    }
  }
  return {
    gaps,
    missingReviews,
    optionalGrades: estimate(
      "ordinaryGrades",
      `${optional.size} ordinary grades (priced individually).`,
      [...optional.values()],
    ),
  };
}
