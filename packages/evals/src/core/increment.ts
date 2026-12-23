import { caseOrder } from "./identity.ts";
import { quotes, reservation } from "./reservations.ts";
import type { Quote, Charge, Capacity } from "./reservations.ts";
import { promptVersion } from "./blind.ts";
import { risk } from "./budget.ts";
import { admission } from "./room.ts";
import type { Room, Workload } from "./room.ts";
import type { QuotaHold } from "./quota.ts";
import { exhaustedProviders, providerOf } from "./quota.ts";
import { judgeKey } from "./votes.ts";
import type { Estimate } from "./effort-pricing.ts";
import { judgePrices, reviewerPrices } from "./effort-pricing.ts";
import type { Pricing } from "./metrics.ts";
import {
  evaluateQuestion,
  includesCase,
  matches,
  recorded,
  saturatedCases,
  select,
} from "./questions.ts";
import type { Catalog, QuestionDetail } from "./questions.ts";
import type { RunSnapshot } from "./audit.ts";
import type { Question } from "./question-schema.ts";
import type { Id, Variant, Cell, RunSpec, Trial } from "./types.ts";
import { nextReps, planMatrix, pendingCells } from "./matrix.ts";

export type EvalInput = {
  questions: Array<Question>;
  catalog: Catalog;
  details?: ReadonlyMap<Id, QuestionDetail>;
};
type PlannedCell = Cell & { builder?: string; model: string; questions: Array<Id>; subject: Quote };
type Bundle = {
  eval: Id;
  caseId: Id;
  cells: Array<PlannedCell>;
  judges: Array<{ panel: Id; judge: Id; variants: Array<Id>; model: string } & Quote>;
  estUsd: number;
};
const round = (value: number) => Math.round(value * 1e8) / 1e8;

export type Filters = {
  capacity?: Capacity;
  bootstrapUsd?: number;
  privateHolds?: ReadonlyArray<QuotaHold>;
  releases?: ReadonlyMap<string, number>;
  caseId?: Id;
  variants?: Array<Id>;
  judges?: Array<string>;
  reps?: number;
};
export function planner(
  history: ReadonlyArray<RunSnapshot>,
  pricing: Pricing,
  budget: number | null,
  filters: Filters = {},
  room?: Room,
  allowPeakPrice = false,
) {
  if (budget !== null && (!Number.isFinite(budget) || budget <= 0)) {
    throw Error("Expected a positive USD budget");
  }
  const usd = filters.bootstrapUsd;
  if (
    usd !== undefined &&
    (!Number.isFinite(usd) ||
      usd <= 0 ||
      budget === null ||
      !filters.caseId ||
      (filters.reps ?? 1) !== 1)
  ) {
    throw Error(
      "--bootstrap-usd requires a positive per-request estimate, --budget, --case and one repetition",
    );
  }
  const bootstrap: Estimate | undefined =
    usd === undefined ? undefined : { usd, source: "unobserved", basis: "bootstrap" };
  const capacity = filters.capacity ?? { reviews: 4, provider: () => 16 };
  const blocked = exhaustedProviders(history, filters.releases, Date.now(), filters.privateHolds);
  const check = room ? admission(room) : undefined;
  const stops = new Set<string>();
  function available(model: string) {
    if (blocked.has(providerOf(model))) {
      stops.add("quota_exhausted: " + providerOf(model));
      return false;
    }
    return true;
  }
  let halted = false;
  function admit(items: Array<Workload>) {
    if (halted) {
      return false;
    }
    const reason = check?.(items);
    if (reason) {
      halted = true;
      stops.add("reserve_stopped: " + reason);
      return false;
    }
    return true;
  }
  const reviewer = (v: Variant) =>
    (!filters.variants || filters.variants.includes(v.id)) &&
    available(v.model) &&
    (!v.builder || available(v.builder));
  const judge = (j: { model: string }) =>
    (!filters.judges || filters.judges.includes(j.model)) && available(j.model);
  const task = (key: Id) => !filters.caseId || filters.caseId === key;
  const cap = budget ?? Infinity;
  const charges: Array<Charge> = [];
  let unpriced = false;
  function fits(items: Array<Charge>, limit = cap, prior = charges) {
    return reservation([...prior, ...items], capacity) <= limit + Number.EPSILON * limit * 8;
  }
  function withinBudget(item: Charge | null, label: string) {
    if (budget === null || (item && fits([item]))) {
      return true;
    }
    stops.add(
      `budget_stopped: ${label} blocked; ${item ? `requires $${item.quote.reservedUsd.toFixed(6)} reserved` : "missing price"}`,
    );
    return false;
  }
  function reserve(items: Array<Charge> | null) {
    if (items) {
      charges.push(...items);
    } else {
      unpriced = true;
    }
    return true;
  }
  const priceBooks = new Map<Id, ReturnType<typeof buildPrices>>();
  function evalPrices(evalId: Id, cases: RunSpec["cases"]) {
    const prior = priceBooks.get(evalId);
    if (prior) {
      return prior;
    }
    const book = buildPrices(evalId, cases);
    priceBooks.set(evalId, book);
    return book;
  }
  function buildPrices(evalId: Id, cases: RunSpec["cases"]) {
    const runs = history.filter((r) => r.spec.eval === evalId);
    const seal = quotes(runs, cases);
    const review = reviewerPrices(runs, pricing),
      grade = judgePrices(runs, "usd", allowPeakPrice ? pricing : undefined);
    return {
      runs,
      review: (v: Variant, task: RunSpec["cases"][number]): Quote | undefined => {
        const role = (model: string) =>
          seal.review(model, task, review({ ...v, model, builder: undefined }, task) ?? bootstrap);
        const main = role(v.model);
        if (!v.builder) {
          return main;
        }
        const worker = role(v.builder);
        if (!main || !worker) {
          return;
        }
        const usd = main.usd + worker.usd,
          reservedUsd = main.reservedUsd + worker.reservedUsd;
        return {
          usd,
          reservedUsd,
          factor: reservedUsd / usd,
          source: "unobserved",
          basis: [main, worker].some((q) => q.basis === "bootstrap") ? "bootstrap" : "orchestrated",
        };
      },
      grade: (model: string, count: number, version: string, pair = false) =>
        seal.judge(
          model,
          count,
          pair,
          version,
          grade(model, count, pair) ?? (pair ? undefined : bootstrap),
        ),
      next: nextReps(runs),
    };
  }
  function requests<
    T extends {
      plan: { judge: { model: string }; promptVersion: string };
      bundle?: { candidates: Array<unknown> };
      pairPrompt?: string;
      /** A price the caller worked out from the request itself; null means it has none. */
      estimate?: Quote | null;
      c: { id: Id };
    },
  >(evalId: Id, cases: RunSpec["cases"], pending: Iterable<T>) {
    const { grade } = evalPrices(evalId, cases);
    return [...pending].flatMap((item) => {
      if (!task(item.c.id) || !judge(item.plan.judge)) {
        return [];
      }
      const estimate =
        item.estimate === undefined
          ? (grade(
              item.plan.judge.model,
              item.bundle?.candidates.length ?? 2,
              item.plan.promptVersion,
              item.pairPrompt !== undefined,
            ) ?? null)
          : item.estimate;
      const charge = estimate
        ? { kind: "judge" as const, model: item.plan.judge.model, quote: estimate }
        : null;
      return withinBudget(charge, `${item.c.id} ${item.plan.judge.model}`) &&
        admit([
          {
            model: item.plan.judge.model,
            role: "vote",
            count: item.pairPrompt ? 1 : (item.bundle?.candidates.length ?? 1),
          },
        ]) &&
        reserve(charge ? [charge] : null)
        ? [
            {
              ...item,
              estimate,
              usd: estimate?.usd ?? null,
              reservedUsd: estimate?.reservedUsd ?? null,
            },
          ]
        : [];
    });
  }
  function matrix(spec: RunSpec, prior?: Array<Trial>) {
    const { review, next } = evalPrices(spec.eval, spec.cases);
    const variants = spec.variants.filter(
      (v) => !filters.variants || filters.variants.includes(v.id),
    );
    const cases = spec.cases.filter((c) => task(c.id));
    const cells = prior
      ? pendingCells(spec, prior, {})
      : planMatrix(cases, variants, spec.reps, []).map((c) => ({
          ...c,
          rep: next(c.caseId, c.variantId) + c.rep - 1,
        }));
    const bootstrapped = new Set<Id>();
    return cells.flatMap((cell) => {
      const v = variants.find((v) => v.id === cell.variantId);
      const c = cases.find((c) => c.id === cell.caseId);
      if (!v || !c || !reviewer(v)) {
        return [];
      }
      if (bootstrap && bootstrapped.has(v.id)) {
        return [];
      }
      bootstrapped.add(v.id);
      const subject = review(v, c) ?? null;
      const charge = subject ? { kind: "review" as const, model: v.model, quote: subject } : null;
      return withinBudget(charge, `${cell.caseId} ${cell.variantId} rep ${cell.rep}`) &&
        admit(
          [v.model, ...(v.builder ? [v.builder] : [])].map((model) => ({
            model,
            role: "review",
            count: 1,
          })),
        ) &&
        reserve(charge ? [charge] : null)
        ? [
            {
              ...cell,
              subject,
              model: v.model,
              builder: v.builder,
              questions: spec.questions,
            },
          ]
        : [];
    });
  }
  return {
    matrix,
    get guard() {
      return {
        serial: charges.some((c) => c.quote.basis === "bootstrap"),
        reservedUsd: unpriced ? null : reservation(charges, capacity),
        risk,
      };
    },
    admit,
    stops,
    requests,
    filters,
    cap,
    budget,
    reviewer,
    judge,
    task,
    evalPrices,
    fits,
    reserve,
    get total() {
      return unpriced ? null : round(charges.reduce((n, c) => n + c.quote.usd, 0));
    },
  };
}
type Planner = ReturnType<typeof planner>;
function bindingCases(q: Question, detail: QuestionDetail) {
  const rule = q.settle.criteria.find((c) => c.id === detail.confidence.limitedBy.criterionId);
  if (!rule) {
    throw Error("Missing limiting criterion");
  }
  if (rule.kind === "retain" || ("measure" in rule && rule.measure === "defect_recall")) {
    return "defects";
  }
  if ("measure" in rule && rule.measure.includes("alarm")) {
    return "clean";
  }
  return "all";
}
function opportunities(input: EvalInput, work: Planner) {
  const { questions, catalog } = input;
  const evalId = questions[0].selector.eval;
  const { runs, review, grade, next } = work.evalPrices(evalId, catalog.cases);
  const active = questions.flatMap((q) => {
    const variants = catalog.variants.filter(
      (v) => matches(q, v) && (!work.filters.variants || work.filters.variants.includes(v.id)),
    );
    const panels = [q.selector.panel].flat();
    const judges = panels.flatMap((key) => catalog.panels.find((p) => p.id === key)?.judges ?? []);
    if (!judges.length) {
      return [];
    }
    const wantsFindings =
      q.measures.some((m) => m.includes("alarm") || m === "defect_recall") ||
      q.settle.criteria.some(
        (c) =>
          c.kind === "judge_effort" ||
          c.kind === "reviewer_effort" ||
          c.kind === "retain" ||
          c.kind === "preference" ||
          c.measure.includes("alarm") ||
          c.measure === "defect_recall",
      );
    if (variants.some((v) => !work.reviewer(v))) {
      return [];
    }
    const rows = select(q, runs, catalog);
    const effort = q.settle.criteria.some((c) => c.kind === "reviewer_effort");
    const saturated = wantsFindings && !q.quality ? saturatedCases(rows) : new Set<Id>();
    const usable = q.quality
      ? rows
      : rows.filter((r) =>
          panels.every((key) => {
            const panel = catalog.panels.find((p) => p.id === key);
            return panel?.judges.every((j) =>
              r.votes.some(
                (v) =>
                  judgeKey(v.grade.judge) === judgeKey(j) &&
                  (!wantsFindings || recorded(r, v.score)),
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
    if (judges.some((j) => !work.judge(j))) {
      if (work.filters.judges && judges.some((j) => !work.filters.judges?.includes(j.model))) {
        work.stops.add("Missing required judge for " + q.id);
      }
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
        seen: new Set(
          counts
            .filter(({ task }) =>
              variants.every((v) =>
                rows.some(
                  (r) => r.task.id === task.id && r.trial.variantId === v.id && r.model === v.model,
                ),
              ),
            )
            .map((c) => c.task.id),
        ),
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
    distinct: boolean;
    provisional: boolean;
    depth: number;
    targets: typeof active;
  }> = [];
  let unknown = false;
  for (const task of catalog.cases) {
    if (!work.task(task.id)) {
      continue;
    }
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
    const max = Math.min(
      work.filters.reps ?? (work.filters.variants || work.filters.bootstrapUsd ? 1 : Infinity),
      Math.max(...involved.map(remaining)),
    );
    const chain = JSON.stringify([
      evalId,
      task.id,
      involved.map((a) => [a.q.id, a.variants.map((v) => v.id)]),
    ]);
    const planned = new Map<Id, number>();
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
        const subject = review(variant, task);
        if (!subject || subject.usd <= 0) {
          missing = true;
          break;
        }
        cells.push({
          caseId: task.id,
          variantId: variant.id,
          model: variant.model,
          builder: variant.builder,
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
        for (const judge of panel.judges) {
          if (!work.judge(judge)) {
            continue;
          }
          const request = JSON.stringify([judgeKey(judge), panel.processReference, ids]);
          if (requests.has(request)) {
            continue;
          }
          requests.add(request);
          const requestPrice = grade(judge.model, ids.length, promptVersion(task.rubric));
          if (!requestPrice || requestPrice.usd <= 0) {
            missing = true;
            break;
          }
          judges.push({
            panel: key,
            judge: judge.id,
            variants: ids,
            model: judge.model,
            ...requestPrice,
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
      if (!estUsd) {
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
        eval: evalId,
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
        distinct: depth === 0 && targets.some((a) => !a.seen.has(task.id)),
        provisional: task.expect?.kind === "clean" && !!task.expect.provisional,
        binding: targets.filter((a) => a.binding === "all" || a.binding === task.expect?.kind)
          .length,
      });
    }
  }
  return { options, unknown };
}

export function planIncrement(
  inputs: Array<EvalInput>,
  history: ReadonlyArray<RunSnapshot>,
  pricing: Pricing,
  budget: number,
  releases?: ReadonlyMap<string, number>,
) {
  return questionPlan(inputs, planner(history, pricing, budget, { releases }));
}
export function questionPlan(inputs: Array<EvalInput>, work: Planner) {
  const { cap: budget } = work;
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
    return groups.map((questions) => opportunities({ ...input, questions }, work));
  });
  const order = inputs.map(({ catalog, questions }) => {
    const evalId = questions[0].selector.eval;
    return {
      eval: evalId,
      cases: caseOrder(
        evalId,
        catalog.cases.filter((c) => questions.some((q) => includesCase(q, c))).map((c) => c.id),
      ),
    };
  });
  const rank = (b: Bundle) => order.find((o) => o.eval === b.eval)?.cases.indexOf(b.caseId) ?? -1;
  const options = choices.flatMap((c) => c.options);
  const groups: Array<Bundle> = [];

  function charges(bundle: Bundle): Array<Charge> {
    return [
      ...bundle.cells.map((c) => ({ kind: "review" as const, model: c.model, quote: c.subject })),
      ...bundle.judges.map((j) => ({ kind: "judge" as const, model: j.model, quote: j })),
    ];
  }
  const used = new Map<Id, Array<Charge>>();
  const progress = new Map<string, number>();
  while (options.length) {
    const eligible = options.filter(
      ({ bundle: b, depth, targets, chain }) =>
        depth === (progress.get(chain) ?? 0) &&
        !groups.some(
          (g) =>
            g.eval === b.eval &&
            g.caseId === b.caseId &&
            g.cells.some((c) =>
              b.cells.some((v) => v.variantId === c.variantId && v.rep === c.rep),
            ),
        ) &&
        targets.some((a) => a.remaining > 0),
    );
    const affordable = eligible.filter(
      ({ bundle, targets }) =>
        work.fits(charges(bundle)) &&
        targets.every(
          (a) =>
            !a.q.budget || work.fits(charges(bundle), a.q.budget.maxUsd, used.get(a.q.id) ?? []),
        ),
    );
    affordable.sort(
      (a, b) =>
        Number(b.distinct) - Number(a.distinct) ||
        b.binding - a.binding ||
        Number(b.bundle.cells.length === 1 && b.targets[0].variants.length > 1) -
          Number(a.bundle.cells.length === 1 && a.targets[0].variants.length > 1) ||
        (a.targets[0].effort && b.targets[0].effort
          ? a.targets[0].coverage - b.targets[0].coverage
          : 0) ||
        a.depth - b.depth ||
        Number(a.provisional) - Number(b.provisional) ||
        b.shared - a.shared ||
        rank(a.bundle) - rank(b.bundle) ||
        a.bundle.estUsd - b.bundle.estUsd ||
        b.closing - a.closing ||
        a.bundle.caseId.localeCompare(b.bundle.caseId),
    );
    const best = affordable[0];
    if (!best) {
      if (eligible.length) {
        work.stops.add("budget_stopped: no remaining complete comparison fits the guarded budget");
      }
      break;
    }
    const { bundle, depth, targets } = best;
    if (
      !work.admit([
        ...bundle.cells.flatMap((c) =>
          (c.builder ? [c.model, c.builder] : [c.model]).map((model) => ({
            model,
            role: "review" as const,
            count: 1,
          })),
        ),
        ...bundle.judges.map((j) => ({
          model: j.model,
          role: "vote" as const,
          count: j.variants.length,
        })),
      ])
    ) {
      break;
    }
    groups.push(bundle);
    work.reserve(charges(bundle));
    if (work.filters.bootstrapUsd !== undefined) {
      break;
    }
    progress.set(best.chain, depth + 1);
    for (const a of targets) {
      a.coverage++;
      used.set(a.q.id, [...(used.get(a.q.id) ?? []), ...charges(bundle)]);
      const before = a.counts.find((c) => c.task.id === bundle.caseId)?.count ?? 0;
      if (before + depth + 1 === a.q.settle.minReps) {
        a.remaining--;
      }
    }
  }
  const cells = groups.reduce((n, g) => n + g.cells.length, 0);
  return {
    budget,
    caseOrder: order,
    guard: work.guard,
    stops: [...work.stops],
    cells,
    estUsd: !cells && choices.some((c) => c.unknown) ? null : work.total,
    groups,
  };
}
