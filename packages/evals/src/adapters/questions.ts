import { pinCase } from "./workspace.ts";
import { decisionHistory, decide } from "./decisions.ts";
import { planIncrement } from "../core/increment.ts";
import { pricingContext } from "./pricing.ts";
import type { Question } from "../core/question-schema.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { InputError, yaml, parseCase, parseVariant, parsePanel } from "../core/parse.ts";
import type { Case, Id } from "../core/types.ts";
import { parseQuestion } from "../core/question-schema.ts";
import { evaluateQuestion, matches } from "../core/questions.ts";
import { quotaReleases, listRuns, loadRuns, definitions, files } from "./store.ts";

export function evalCases(root: string, evalId: Id) {
  const dir = join(root, "definitions", evalId);
  return definitions(join(dir, "cases"), parseCase).map((c) => pinCase(join(root, ".."), dir, c));
}
// Missing or unpinnable definitions cannot correct a stored revision.
export function reportCases(root: string, evalId: Id, snapshots: ReadonlyArray<Case>) {
  const dir = join(root, "definitions", evalId),
    folder = join(dir, "cases");
  const saved = new Map(snapshots.map((c) => [c.id, c]));
  const current = files(folder, ".yaml").flatMap((file) => {
    try {
      const task = yaml(readFileSync(join(folder, file), "utf8"), parseCase);
      return [pinCase(join(root, ".."), dir, task)];
    } catch {
      return [];
    }
  });
  for (const task of current) {
    saved.set(task.id, task);
  }
  return [...saved.values()];
}
export function questions(root: string, target?: Id) {
  const folder = join(root, "questions");
  return files(folder, ".md").flatMap((file) => {
    if (file === "README.md" || (target && file !== `${target}.md`)) {
      return [];
    }
    const q = parseQuestion(readFileSync(join(folder, file), "utf8"));
    if (file !== `${q.id}.md`) {
      throw new InputError(`Question id mismatch: ${file}`);
    }
    return [q];
  });
}
function inputs(root: string, selected: Array<Question>) {
  const variants = definitions(join(root, "variants"), parseVariant);
  const panels = definitions(join(root, "panels"), parsePanel);
  const references = new Map(
    panels.flatMap((p) =>
      p.processReference &&
      selected.some((q) => q.quality?.panel === p.id || [q.selector.panel].flat().includes(p.id))
        ? [[p.id, readFileSync(join(root, p.processReference), "utf8")] as const]
        : [],
    ),
  );
  return [...Map.groupBy(selected, (q) => q.selector.eval)].map(([evalId, group]) => ({
    questions: group,
    catalog: { variants, panels, references, cases: evalCases(root, evalId) },
  }));
}
export function questionInputs(root: string, ids: Array<Id>, evalId?: Id, pairPanel?: Id) {
  const selected = !ids.length
    ? questions(root).filter((q) => !evalId || q.selector.eval === evalId)
    : ids.map((key) => {
        const [q] = questions(root, key);
        if (!q || (evalId && q.selector.eval !== evalId)) {
          throw new InputError(`Unknown question: ${key}`);
        }
        return q;
      });
  const evals = inputs(
    root,
    pairPanel
      ? selected.map((q) => (q.quality ? { ...q, quality: { ...q.quality, panel: pairPanel } } : q))
      : selected,
  );
  for (const { catalog, questions: group } of evals) {
    for (const q of group) {
      const filter = q.selector.variants;
      if (
        Array.isArray(filter) &&
        filter.some((key) => !catalog.variants.some((v) => v.id === key))
      ) {
        throw new InputError(`Missing variant for ${q.id}`);
      }
      if (!catalog.variants.some((v) => matches(q, v))) {
        throw new InputError(`No variants for ${q.id}`);
      }
      if ([q.selector.panel].flat().some((key) => !catalog.panels.some((p) => p.id === key))) {
        throw new InputError(`Unknown panel for ${q.id}`);
      }
    }
  }
  return evals;
}
export type QuestionCache = Map<
  Id,
  { fingerprint: string; detail: ReturnType<typeof evaluateQuestion> }
>;
export function questionDetails(root: string, target?: Id, cache?: QuestionCache) {
  const selected = questions(root, target);
  if (!selected.length) {
    return [];
  }
  const runs = loadRuns(root, listRuns(root));
  const budget = Number(process.env.OFFICE_EVALS_INCREMENT_BUDGET ?? 2);
  const { pricing } = pricingContext();
  return inputs(root, selected).flatMap(({ questions: group, catalog }) =>
    group.map((q) => {
      const fingerprint = cache
        ? new Bun.CryptoHasher("sha256")
            .update(JSON.stringify([q, runs, catalog, [...catalog.references]]))
            .digest("hex")
        : "";
      const prior = cache?.get(q.id);
      const detail =
        prior?.fingerprint === fingerprint ? prior.detail : evaluateQuestion(q, runs, catalog);
      cache?.set(q.id, { fingerprint, detail });
      const { cells, estUsd } = planIncrement(
        [{ questions: [q], catalog, details: new Map([[q.id, detail]]) }],
        runs,
        pricing,
        budget,
        quotaReleases(root),
      );
      const { previous, records } = decisionHistory(root, q.id);
      const latest = new Map(
        records.flatMap(({ group, version, ownerDecision }) =>
          version === q.ruleVersion
            ? [[group + "/" + ownerDecision.setting, { group, version, ownerDecision }] as const]
            : [],
        ),
      );
      return {
        ...detail,
        ruleHistory: previous,
        ownerDecisions: [...latest.values()],
        decisionHistory: records,
        nextIncrement: { cells, estUsd },
      };
    }),
  );
}

export function recordDecision(root: string, key: Id, value: unknown) {
  return decide(root, key, value, questionDetails(root, key)[0]);
}

export function reportRun(root: string, runId: Id) {
  const [run] = loadRuns(root, [runId]);
  const references = new Map<Id, string>();
  for (const p of run.panels) {
    if (!p.processReference) {
      continue;
    }
    try {
      references.set(p.id, readFileSync(join(root, p.processReference), "utf8"));
    } catch {
      // This panel cannot establish current scores. Its history is still readable.
    }
  }
  return { ...run, currentCases: reportCases(root, run.spec.eval, run.spec.cases), references };
}
