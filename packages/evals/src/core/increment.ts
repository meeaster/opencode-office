import { exhaustedProviders, providerOf } from "./quota.ts";
import { judgeKey } from "./votes.ts";
import { judgeCosts } from "./costs.ts";
import type { Pricing } from "./metrics.ts";
import { summarizeSessionTree } from "./metrics.ts";
import {
  eligibleJudge,
  evaluateQuestion,
  historicalCase,
  includesCase,
  matches,
  recorded,
  saturatedCases,
  select,
} from "./questions.ts";
import type { Catalog, QuestionDetail } from "./questions.ts";
import type { RunSnapshot } from "./audit.ts";
import type { Question } from "./question-schema.ts";
import type { Case, Id, Variant, Cell, SessionTreeMetrics } from "./types.ts";
import { nextReps } from "./matrix.ts";

export type SuiteInput = {
  questions: Array<Question>;
  catalog: Catalog;
  details?: ReadonlyMap<Id, QuestionDetail>;
};
type Estimate = { usd: number; source: "observed" | "repriced" | "sibling" };
type PlannedCell = Cell & { model: string; questions: Array<Id>; subject: Estimate };
type Bundle = {
  suite: Id;
  caseId: Id;
  cells: Array<PlannedCell>;
  judges: Array<{ panel: Id; judge: Id; variants: Array<Id>; usd: number }>;
  estUsd: number;
};
const round = (value: number) => Math.round(value * 1e8) / 1e8;

// Model fixed review overhead separately from the marginal cost of reading the diff.
function predict(samples: Array<{ size?: number; usd: number }>, size?: number) {
  const average = samples.reduce((sum, s) => sum + s.usd, 0) / samples.length;
  if (!size) {
    return average;
  }
  const sized = samples.flatMap((s) => (s.size ? [{ x: s.size, y: s.usd }] : []));
  if (!sized.length) {
    return average;
  }
  const x = sized.reduce((n, s) => n + s.x, 0) / sized.length;
  const y = sized.reduce((n, s) => n + s.y, 0) / sized.length;
  const variance = sized.reduce((n, s) => n + (s.x - x) ** 2, 0);
  const covariance = sized.reduce((n, s) => n + (s.x - x) * (s.y - y), 0);
  const slope = variance ? Math.max(0, Math.min(y / x, covariance / variance)) : y / (2 * x);
  return y + slope * (size - x);
}
function estimates(runs: ReadonlyArray<RunSnapshot>, catalog: Catalog, pricing: Pricing) {
  const history = runs.flatMap((run) =>
    run.trials.flatMap((t) => {
      const v = run.spec.variants.find((v) => v.id === t.variantId),
        c = run.spec.cases.find((c) => c.id === t.caseId);
      if (!v || !c || t.outcome.status !== "completed") {
        return [];
      }
      const m = t.outcome.metrics;
      const usd = m.reportedCost + m.estimatedCost;
      if (!(usd > 0)) {
        return [];
      }
      return [{ v, size: historicalCase(c, catalog.cases).size, usd, m }];
    }),
  );
  const grades = runs
    .flatMap((r) => r.grades)
    .filter((g) => g.status !== "quota_exhausted" && g.metrics);
  function subject(v: Variant, task: Case): Estimate | undefined {
    const exact = history.filter((h) => h.v.id === v.id && h.v.model === v.model);
    const known = exact.length ? exact : history.filter((h) => h.v.model === v.model);
    if (known.length) {
      return { usd: round(predict(known, task.size)), source: "observed" };
    }
    const sibling = history.filter(
      (h) =>
        h.v.model.split("#")[0] === v.model.split("#")[0] &&
        (h.v.axes?.skill ?? catalog.variants.find((x) => x.id === h.v.id)?.axes?.skill) ===
          v.axes?.skill,
    );
    if (sibling.length) {
      return { usd: round(predict(sibling, task.size)), source: "sibling" };
    }
    // With no subject samples for a model, price comparable single-session token
    // counts at its base rates. Session totals cannot identify message tiers.
    const peers = history.filter((h) => !h.m.subagents);
    const same = peers.filter(
      (h) =>
        v.axes?.skill &&
        catalog.variants.find((p) => p.id === h.v.id)?.axes?.skill === v.axes.skill,
    );
    const samples = (same.length ? same : peers).flatMap((h) => {
      const usage = summarizeSessionTree(
        [{ session: "sample", model: v.model, tokens: h.m.tokens, toolCalls: 0, errors: 0 }],
        pricing,
        undefined,
        true,
      );
      return usage.partial || !usage.estimatedCost
        ? []
        : [{ size: h.size, usd: usage.estimatedCost }];
    });
    if (samples.length) {
      return { usd: round(predict(samples, task.size)), source: "repriced" };
    }
    return undefined;
  }
  function vote(model: string) {
    const byModel = grades.filter((g) => g.judge.model === model);
    return judgeCosts(byModel).costPerVote;
  }
  return { subject, vote };
}

function bindingCases(q: Question, detail: QuestionDetail) {
  const rule = q.settle.criteria.find((c) => c.id === detail.confidence.limitedBy.criterionId);
  if (!rule) {
    throw Error("Missing limiting criterion");
  }
  if (rule.kind === "rank") {
    const clean = detail.arms.some((a) => a.falseAlarmsPerClean === null);
    const defects = detail.arms.some((a) => a.defectRecall === null);
    if (clean !== defects) {
      return clean ? "clean" : "defects";
    }
  }
  if (rule.kind === "retain" || ("measure" in rule && rule.measure === "defect_recall")) {
    return "defects";
  }
  if ("measure" in rule && rule.measure.includes("alarm")) {
    return "clean";
  }
  return "all";
}
function opportunities(
  input: SuiteInput,
  history: ReadonlyArray<RunSnapshot>,
  pricing: Pricing,
  budget: number,
) {
  const { questions, catalog } = input;
  const suite = questions[0].selector.suite;
  const runs = history.filter((r) => r.spec.suite === suite);
  const blocked = exhaustedProviders(history);
  const available = (judge: { model: string }) => !blocked.has(providerOf(judge.model));
  const costs = estimates(runs, catalog, pricing);
  const next = nextReps(runs);
  const active = questions.flatMap((q) => {
    if (q.conclusion) {
      return [];
    }
    const variants = catalog.variants.filter((v) => matches(q, v));
    const panels = [q.selector.panel].flat();
    const judges = panels.flatMap(
      (key) => catalog.panels.find((p) => p.id === key)?.judges.filter(available) ?? [],
    );
    if (
      !judges.length ||
      variants.some((v) => !judges.some((j) => eligibleJudge(q, v.model, j.model)))
    ) {
      return [];
    }
    const wantsFindings =
      q.measures.some((m) => m.includes("alarm") || m === "defect_recall") ||
      q.settle.criteria.some(
        (c) =>
          c.kind === "judge_effort" ||
          c.kind === "reviewer_effort" ||
          c.kind === "retain" ||
          c.kind === "rank" ||
          c.measure.includes("alarm") ||
          c.measure === "defect_recall",
      );
    if (variants.some((v) => !available(v))) {
      return [];
    }
    const rows = select(q, runs, catalog);
    const effort = q.settle.criteria.some((c) => c.kind === "reviewer_effort");
    const saturated = wantsFindings && !effort ? saturatedCases(rows) : new Set<Id>();
    const usable = rows.filter((r) =>
      panels.every((key) => {
        const panel = catalog.panels.find((p) => p.id === key);
        return panel?.judges.every(
          (j) =>
            !available(j) ||
            !eligibleJudge(q, r.model, j.model) ||
            r.votes.some(
              (v) =>
                judgeKey(v.grade.judge) === judgeKey(j) && (!wantsFindings || recorded(r, v.score)),
            ),
        );
      }),
    );
    const counts = catalog.cases.flatMap((task) => {
      if (!includesCase(q, task) || !variants.length) {
        return [];
      }
      const have = new Map(
        variants.map((v) => [
          v.id,
          usable.filter(
            (r) => r.task.id === task.id && r.trial.variantId === v.id && r.model === v.model,
          ).length,
        ]),
      );
      return [{ task, count: Math.min(...have.values()), have }];
    });
    const binding = effort
      ? "all"
      : bindingCases(q, input.details?.get(q.id) ?? evaluateQuestion(q, runs, catalog));
    const complete = counts.filter((c) => c.count >= q.settle.minReps).length;
    if (
      complete >= q.settle.minCases &&
      (binding === "all" || counts.some((c) => c.task.expect?.kind === binding && c.count > 0))
    ) {
      return [];
    }
    return [
      {
        q,
        variants,
        panels,
        counts,
        effort,
        coverage: counts.reduce((sum, c) => sum + Math.min(c.count, q.settle.minReps), 0),
        seen: new Set(rows.map((r) => r.task.id)),
        saturated,
        binding,
        remaining: Math.max(1, q.settle.minCases - complete),
      },
    ];
  });
  const options: Array<{
    bundle: Bundle;
    chain: string;
    shared: number;
    closing: number;
    binding: number;
    seen: boolean;
    provisional: boolean;
    depth: number;
    targets: typeof active;
  }> = [];
  let unknown = false;
  for (const task of catalog.cases) {
    const involved = active.filter((a) => includesCase(a.q, task));
    if (involved.some((a) => a.saturated.has(task.id))) {
      continue;
    }
    if (!involved.length) {
      continue;
    }
    if (
      involved.every(
        (a) => (a.counts.find((c) => c.task === task)?.count ?? 0) >= a.q.settle.minReps,
      )
    ) {
      continue;
    }
    const remaining = (a: (typeof active)[number]) =>
      a.q.settle.minReps - (a.counts.find((c) => c.task === task)?.count ?? 0);
    const max = Math.max(...involved.map(remaining));
    const chain = JSON.stringify([
      suite,
      task.id,
      involved.map((a) => [a.q.id, a.variants.map((v) => v.id)]),
    ]);
    const planned = new Map<Id, number>();
    let cumulative = 0;
    for (let depth = 0; depth < max; depth++) {
      const targets = involved.filter((a) => remaining(a) > depth);
      const needs = (a: (typeof active)[number], v: Variant) => {
        if (!a.variants.includes(v)) {
          return false;
        }
        const c = a.counts.find((c) => c.task === task);
        return !c || (c.have.get(v.id) ?? 0) <= c.count + depth;
      };
      const variants = catalog.variants.filter((v) => targets.some((a) => needs(a, v)));
      const cells: Array<PlannedCell> = [];
      const judges: Bundle["judges"] = [];
      let missing = false;
      for (const variant of variants) {
        const subject = costs.subject(variant, task);
        if (!subject || subject.usd <= 0) {
          missing = true;
          break;
        }
        cells.push({
          caseId: task.id,
          variantId: variant.id,
          model: variant.model,
          rep: next(task.id, variant.id) + (planned.get(variant.id) ?? 0),
          questions: targets.flatMap((a) => (needs(a, variant) ? [a.q.id] : [])),
          subject,
        });
      }
      const requests = new Set<string>();
      for (const key of new Set(targets.flatMap((a) => a.panels))) {
        const panel = catalog.panels.find((p) => p.id === key);
        if (!panel) {
          missing = true;
          break;
        }
        const ids = variants.flatMap((v) =>
          targets.some((a) => a.panels.includes(key) && needs(a, v)) ? [v.id] : [],
        );
        if (!ids.length) {
          continue;
        }
        for (const [index, judge] of panel.judges.entries()) {
          if (!available(judge)) {
            continue;
          }
          const request = JSON.stringify([
            judgeKey(judge),
            judge.seedOffset ?? index,
            panel.processReference,
            ids,
          ]);
          if (requests.has(request)) {
            continue;
          }
          requests.add(request);
          const vote = costs.vote(judge.model);
          if (vote === null || vote <= 0) {
            missing = true;
            break;
          }
          judges.push({
            panel: key,
            judge: judge.id,
            variants: ids,
            usd: round(vote * ids.length),
          });
        }
      }
      if (missing) {
        unknown = true;
        break;
      }
      cells.sort((a, b) => a.subject.usd - b.subject.usd || a.variantId.localeCompare(b.variantId));
      const estUsd = round(
        cells.reduce((s, c) => s + c.subject.usd, 0) + judges.reduce((s, j) => s + j.usd, 0),
      );
      cumulative = round(cumulative + estUsd);
      if (!estUsd || cumulative > budget) {
        break;
      }
      for (const c of cells) {
        planned.set(c.variantId, (planned.get(c.variantId) ?? 0) + 1);
      }
      const shared = cells.filter(
        (c) => targets.filter((a) => c.questions.includes(a.q.id)).length > 1,
      ).length;
      const closing = targets.filter((a) => remaining(a) === depth + 1).length;
      const bundle = {
        suite,
        caseId: task.id,
        cells,
        judges,
        estUsd,
      };
      options.push({
        bundle,
        chain,
        shared,
        closing,
        depth,
        targets,
        seen: depth > 0 || involved.some((a) => a.seen.has(task.id)),
        provisional: task.expect?.kind === "clean" && !!task.expect.provisional,
        binding: targets.filter((a) => a.binding === "all" || a.binding === task.expect?.kind)
          .length,
      });
    }
  }
  return { options, unknown };
}

export function planIncrement(
  inputs: Array<SuiteInput>,
  history: ReadonlyArray<RunSnapshot>,
  pricing: Pricing,
  budget: number,
) {
  if (!Number.isFinite(budget) || budget <= 0) {
    throw Error("Expected a positive USD budget");
  }
  const choices = inputs.flatMap((input) => {
    const ordinary = input.questions.filter(
      (q) => !q.references && !q.settle.criteria.some((c) => c.kind === "reviewer_effort"),
    );
    const groups = ordinary.length ? [ordinary] : [];
    for (const q of input.questions) {
      for (const rule of q.settle.criteria) {
        if (rule.kind === "reviewer_effort") {
          groups.push([
            {
              ...q,
              selector: { ...q.selector, variants: [rule.arm, rule.against] },
              settle: { ...q.settle, criteria: [rule] },
            },
          ]);
        }
      }
    }
    return groups.map((questions) =>
      opportunities({ ...input, questions }, history, pricing, budget),
    );
  });
  const options = choices.flatMap((c) => c.options);
  const groups: Array<Bundle> = [];
  let total = 0;
  const used = new Map<Id, number>();
  const progress = new Map<string, number>();
  while (options.length) {
    const eligible = options.filter(
      ({ bundle: b, depth, targets, chain }) =>
        depth === (progress.get(chain) ?? 0) &&
        !groups.some(
          (g) =>
            g.suite === b.suite &&
            g.caseId === b.caseId &&
            g.cells.some((c) =>
              b.cells.some((v) => v.variantId === c.variantId && v.rep === c.rep),
            ),
        ) &&
        round(total + b.estUsd) <= budget &&
        targets.some((a) => a.remaining > 0) &&
        targets.every(
          (a) => round((used.get(a.q.id) ?? 0) + b.estUsd) <= (a.q.budget?.maxUsd ?? budget),
        ),
    );
    eligible.sort(
      (a, b) =>
        b.binding - a.binding ||
        Number(b.bundle.cells.length === 1 && b.targets[0].variants.length > 1) -
          Number(a.bundle.cells.length === 1 && a.targets[0].variants.length > 1) ||
        (a.targets[0].effort && b.targets[0].effort
          ? a.targets[0].coverage - b.targets[0].coverage
          : 0) ||
        a.depth - b.depth ||
        Number(a.seen) - Number(b.seen) ||
        Number(a.provisional) - Number(b.provisional) ||
        b.shared - a.shared ||
        a.bundle.estUsd - b.bundle.estUsd ||
        b.closing - a.closing ||
        a.bundle.caseId.localeCompare(b.bundle.caseId),
    );
    const best = eligible[0];
    if (!best) {
      break;
    }
    const { bundle, depth, targets } = best;
    groups.push(bundle);
    total = round(total + bundle.estUsd);
    progress.set(best.chain, depth + 1);
    for (const a of targets) {
      a.coverage++;
      used.set(a.q.id, round((used.get(a.q.id) ?? 0) + bundle.estUsd));
      const before = a.counts.find((c) => c.task.id === bundle.caseId)?.count ?? 0;
      if (before + depth + 1 === a.q.settle.minReps) {
        a.remaining--;
      }
    }
  }
  const cells = groups.reduce((n, g) => n + g.cells.length, 0);
  return { budget, cells, estUsd: !cells && choices.some((c) => c.unknown) ? null : total, groups };
}
export function spendingLimit(budget: number) {
  let spent = 0;
  return {
    before(estimate: number) {
      if (!Number.isFinite(estimate) || estimate <= 0 || round(spent + estimate) > budget) {
        throw Error(
          `Budget stop: $${spent.toFixed(4)} recorded; next request would exceed $${budget}.`,
        );
      }
    },
    record(metrics: SessionTreeMetrics) {
      spent = round(spent + metrics.estimatedCost + metrics.reportedCost);
      if (metrics.partial) {
        throw Error("Budget stop: incomplete cost capture. Inspect the run before continuing.");
      }
      if (spent > budget) {
        throw Error(`Budget stop: measured $${spent.toFixed(4)} exceeds $${budget}.`);
      }
    },
  };
}
