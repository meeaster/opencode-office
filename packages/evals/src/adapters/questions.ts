import { isBuildQuestion, lensPanel, withBuildResults } from "../core/build-results.ts";
import { buildSnapshots } from "./lenses.ts";
import { processReference } from "./paths.ts";
import { pinCase } from "./workspace.ts";
import type { Question } from "../core/question-schema.ts";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  list,
  object,
  positive,
  text,
  InputError,
  yaml,
  parseCase,
  parseVariant,
  parsePanel,
} from "../core/parse.ts";
import type { Case, Id } from "../core/types.ts";
import { parseQuestion } from "../core/question-schema.ts";
import { evaluateQuestion, matches } from "../core/questions.ts";
import { listRuns, loadAuditRuns, loadRuns, definitions, files } from "./store.ts";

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
        ? [[p.id, processReference(root, join(root, p.processReference))] as const]
        : [],
    ),
  );
  return [...Map.groupBy(selected, (q) => q.selector.eval)].map(([evalId, group]) => ({
    questions: group,
    catalog: { variants, panels, references, cases: evalCases(root, evalId) },
  }));
}
/** A build alone doesn't identify a panel when questions share the experiment. */
export function buildJudges(root: string, evalId: Id, cases: ReadonlyArray<Case>, target?: Id) {
  const selected = questions(root, target).filter(
    (q) => q.selector.eval === evalId && isBuildQuestion(q, cases),
  );
  if (selected.length !== 1) {
    return undefined;
  }
  const [q] = selected;
  const panels = definitions(join(root, "panels"), parsePanel);
  return { question: q.id, judges: lensPanel(q, { panels }).judges };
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
        throw new InputError(`Missing setup for ${q.id}`);
      }
      if (!catalog.variants.some((v) => matches(q, v))) {
        throw new InputError(`No setups for ${q.id}`);
      }
      if ([q.selector.panel].flat().some((key) => !catalog.panels.some((p) => p.id === key))) {
        throw new InputError(`Unknown panel for ${q.id}`);
      }
    }
  }
  return evals;
}
function ruleHistory(root: string, key: Id) {
  const path = join(root, "questions", key + ".history.json");
  if (!existsSync(path)) {
    return [];
  }
  return list(JSON.parse(readFileSync(path, "utf8")), (value) => {
    const r = object(value);
    const at = text(r.at, "archive date");
    if (!Number.isFinite(Date.parse(at))) {
      throw new InputError("Invalid rule archive date");
    }
    return {
      version: positive(r.version, "version"),
      at,
      rule: text(r.rule, "rule"),
      status: text(r.status, "status"),
      criteria: list(r.criteria, (item) => {
        const c = object(item);
        return {
          text: text(c.text, "criterion"),
          result: text(c.result, "result"),
          detail: typeof c.detail === "string" ? c.detail : null,
        };
      }),
    };
  });
}

export type QuestionCache = Map<
  Id,
  { fingerprint: string; detail: ReturnType<typeof withBuildResults> }
>;
export function questionDetails(root: string, target?: Id, cache?: QuestionCache) {
  const selected = questions(root, target);
  if (!selected.length) {
    return [];
  }
  const runs = buildSnapshots(root, loadAuditRuns(root, listRuns(root)));
  return inputs(root, selected).flatMap(({ questions: group, catalog }) =>
    group.map((q) => {
      const fingerprint = cache
        ? new Bun.CryptoHasher("sha256")
            .update(JSON.stringify([q, runs, catalog, [...catalog.references]]))
            .digest("hex")
        : "";
      const prior = cache?.get(q.id);
      const detail =
        prior?.fingerprint === fingerprint
          ? prior.detail
          : withBuildResults(evaluateQuestion(q, runs, catalog), runs, catalog);
      cache?.set(q.id, { fingerprint, detail });
      return { ...detail, ruleHistory: ruleHistory(root, q.id) };
    }),
  );
}

export function reportRun(root: string, runId: Id) {
  const [run] = buildSnapshots(root, loadRuns(root, [runId]));
  const references = new Map<Id, string>();
  for (const p of run.panels) {
    if (!p.processReference) {
      continue;
    }
    try {
      references.set(p.id, processReference(root, join(root, p.processReference)));
    } catch {
      // This panel cannot establish current scores. Its history is still readable.
    }
  }
  return { ...run, currentCases: reportCases(root, run.spec.eval, run.spec.cases), references };
}
