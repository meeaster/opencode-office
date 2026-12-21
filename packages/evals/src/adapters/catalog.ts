import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { id, object, parsePanel, text, yaml, InputError, list } from "../core/parse.ts";
import type { RunSnapshot } from "../core/audit.ts";
import type { Question } from "../core/question-schema.ts";
import type { Case, Id } from "../core/types.ts";
import { buildSnapshots } from "./patches.ts";
import { reportCases, questions } from "./questions.ts";
import { loadRuns, listRuns, definitions } from "./store.ts";
import { publicCase } from "../core/web-evidence.ts";
import { runSummary } from "../core/web-api.ts";
import { reviewerNames } from "../core/versions.ts";

export function evalCatalog(root: string, target?: Id) {
  const base = join(root, "definitions");
  if (!existsSync(base)) {
    return [];
  }
  const history = listRuns(root).flatMap((runId) => {
      try {
        return buildSnapshots(root, loadRuns(root, [runId], target));
      } catch {
        return [];
      }
    }),
    registered = questions(root);
  const panels = definitions(join(root, "panels"), parsePanel);
  return readdirSync(base, { withFileTypes: true }).flatMap((entry) => {
    if (!entry.isDirectory() || (target && entry.name !== target)) {
      return [];
    }
    const key = id(entry.name);
    const path = join(base, key, "eval.yaml");
    const config = existsSync(path)
      ? yaml(readFileSync(path, "utf8"), (v) => object(v, "title defaultJudgePanel process"))
      : {};
    const title = config.title === undefined ? key : text(config.title, "title");
    const defaultJudgePanel =
      config.defaultJudgePanel === undefined ? null : id(config.defaultJudgePanel);
    if (defaultJudgePanel && !panels.some((p) => p.id === defaultJudgePanel)) {
      throw new InputError("Unknown default panel");
    }
    const process =
      config.process === undefined
        ? ["Prepare pinned workspace", "Run OpenCode", "Check output", "Judge blind candidates"]
        : list(config.process, (v) => text(v, "step"));
    const runs = history.filter((r) => r.spec.eval === key);
    const tasks = reportCases(
      root,
      key,
      runs.flatMap((r) => r.spec.cases),
    );
    return [catalogEntry({ key, title, defaultJudgePanel, process, runs, tasks, registered })];
  });
}

export function catalogEntry({
  key,
  title,
  defaultJudgePanel,
  process,
  runs,
  tasks,
  registered,
}: {
  key: Id;
  title: string;
  defaultJudgePanel: Id | null;
  process: Array<string>;
  runs: Array<RunSnapshot>;
  tasks: Array<Case>;
  registered: Array<Question>;
}) {
  const cases = tasks.map((c) => ({
    id: c.id,
    changeKind: c.changeKind ?? null,
    size: c.size ?? null,
    prompt: c.prompt,
    refs: c.workspace.map((w) => w.ref),
    ...publicCase(c),
    rubric: c.rubric ? { criteria: c.rubric.criteria, notes: c.rubric.notes } : null,
    checks: c.checks.map((x) => x.id),
  }));
  const names = reviewerNames(runs);
  const setups = [
    ...new Map(
      runs.flatMap((r) =>
        r.spec.variants.map(
          (v) =>
            [
              v.id,
              {
                id: v.id,
                ...names.identity(v.model),
                axes: { skill: v.axes?.skill },
                environment: v.environment.kind,
              },
            ] as const,
        ),
      ),
    ).values(),
  ];
  const trials = runs.flatMap((r) => r.trials);
  const coverage = cases.flatMap((c) =>
    setups.map((v) => {
      const items = trials.filter((t) => t.caseId === c.id && t.variantId === v.id);
      return {
        caseId: c.id,
        variantId: v.id,
        completed: items.filter((t) => t.outcome.status === "completed").length,
        attempts: items.length,
      };
    }),
  );
  const linked = registered.flatMap((q) =>
    q.selector.eval === key ? [{ id: q.id, title: q.title }] : [],
  );
  const summaries = runs
    .map(runSummary)
    .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0) || b.runId.localeCompare(a.runId));
  const billing = new Set(summaries.map((r) => r.cost.billing).filter((b) => b !== "unknown"));
  const summary = {
    cost: {
      usd: summaries.reduce<number | null>(
        (total, { cost }) => (cost.usd === null ? total : (total ?? 0) + cost.usd),
        null,
      ),
      partial: summaries.some((r) => r.cost.partial),
      billing: billing.size > 1 ? "mixed" : (billing.values().next().value ?? "unknown"),
    },
    latestRunId: summaries[0]?.runId ?? null,
    coveredCells: coverage.filter((c) => c.completed > 0).length,
    totalCells: coverage.length,
    defectCount: tasks.filter((c) => c.expect?.kind === "defects").length,
    cleanCount: tasks.filter((c) => c.expect?.kind === "clean").length,
    id: key,
    title,
    defaultJudgePanel,
    caseCount: cases.length,
    setupCount: setups.length,
    runCount: runs.length,
    questionCount: linked.length,
    completedTrials: trials.filter((t) => t.outcome.status === "completed").length,
  };
  return {
    summary,
    detail: {
      ...summary,
      process,
      cases,
      setups,
      coverage,
      questions: linked,
      runs: summaries,
    },
  };
}
