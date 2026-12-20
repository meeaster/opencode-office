import { judgePrices } from "./core/effort-pricing.ts";
import { BudgetStop, spendingLimit } from "./core/increment.ts";
import { increment, questionDetails, questions } from "./adapters/questions.ts";
import {
  formatQuestions,
  summary as questionSummary,
  matches,
  includesCase,
} from "./core/questions.ts";
import { providerLimits } from "./core/quota.ts";
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { id, parseCase, parsePanel, parseVariant, positive, unique, yaml } from "./core/parse.ts";
import { nextReps, pendingCells, planMatrix, trialKey } from "./core/matrix.ts";
import type { RunSpec, TrialOutcome, Check, Id } from "./core/types.ts";
import { aggregateRun, formatMarkdownReport, formatJsonReport } from "./core/report.ts";
import { audit, formatAuditJson, formatAuditMarkdown } from "./core/audit.ts";
import { startEvalServer } from "./adapters/server.ts";
import { startJob, listRuns, loadRuns, store } from "./adapters/store.ts";
import type { JobWriter, Store } from "./adapters/store.ts";
import { pinCase, workspace } from "./adapters/workspace.ts";
import { capture, invoke, validateEnvironment } from "./adapters/opencode.ts";
import { runChecks } from "./adapters/checks.ts";
import { grade, pendingGrades } from "./adapters/judges.ts";

function print(line: string) {
  process.stdout.write(line + "\n");
}
const limits = providerLimits();
let job: JobWriter | undefined;
const help = `office-eval validate <suite> [--variants v1,v2] [--panel name]
office-eval run --question id[,id...] --budget USD [--dry-run]
office-eval questions [id] [--format md|json]
office-eval run <suite> [--question id] --variants v1,v2 [--reps N] [--case id] [--variant id] [--concurrency N] [--timeout S] [--dry-run]
office-eval run --resume <run-id> [--case id] [--variant id] [--concurrency N] [--timeout S] [--dry-run]
office-eval grade <run-id> --panel name [--process-ref path] [--seed N] [--dry-run]
office-eval report <run-id> [--panel name] [--format md|json] [--promote]
office-eval audit [--suite <suite>] [--runs <id1,id2,...>] [--format md|json]
office-eval serve [--host 127.0.0.1] [--port 8789] [--base-path /evals] [--web-dir <path>]
Exit 4: budget_stopped. Completed work is retained. Preview the next increment before continuing.
Exit 3: quota exhausted. Work for that provider stops. Only resume or regrade after owner approval.`;
const office = resolve(process.env.OFFICE_DIR || process.cwd());
const root = join(office, "evals");
const suiteDir = (suite: Id) => join(root, "suites", suite);
function load<T>(path: string, parse: (v: unknown) => T) {
  try {
    return yaml(readFileSync(path, "utf8"), parse);
  } catch (error) {
    throw Error(`${path}: ${error}`, { cause: error });
  }
}
function named<T extends { id: Id }>(folder: string, name: string, parse: (v: unknown) => T) {
  const item = load(join(root, folder, id(name) + ".yaml"), parse);
  if (item.id !== name) {
    throw Error(`${folder}/${name}.yaml: mismatched id`);
  }
  return item;
}
function panel(name: string | undefined, override?: string) {
  if (!name) {
    throw Error("Expected --panel");
  }
  const value = named("panels", name, parsePanel);
  const path = override
    ? resolve(override)
    : value.processReference && join(root, value.processReference);
  return { value, reference: path ? readFileSync(path, "utf8") : "" };
}
function select<T extends { id: Id }>(values: Array<T>, name?: string) {
  if (name === undefined) {
    return values;
  }
  const found = values.find((v) => v.id === id(name));
  if (!found) {
    throw Error(`Unknown selection: ${name}`);
  }
  return [found];
}
async function run(
  storage: Store,
  runId: Id,
  spec: RunSpec,
  options: {
    resume?: string;
    case?: string;
    variant?: string;
    concurrency?: string;
    timeout?: string;
    "dry-run"?: boolean;
  },
  meter?: { limit: ReturnType<typeof spendingLimit>; prices: Map<Id, number> },
) {
  const concurrency = positive(Number(options.concurrency ?? 1), "concurrency");
  const timeout = positive(Number(options.timeout ?? spec.timeout), "timeout");
  const cases = select(spec.cases, options.case);
  const variants = select(spec.variants, options.variant);
  const cells = pendingCells(spec, options.resume ? storage.trials() : [], options);
  if (options["dry-run"]) {
    print(JSON.stringify(cells, null, 2));
    return;
  }
  if (!options.resume) {
    storage.create({ ...spec, cases, variants, cells });
  }
  job?.plan(
    meter
      ? { runId, suite: spec.suite }
      : {
          runId,
          suite: spec.suite,
          questions: spec.questions,
          cells: cells.length,
        },
  );
  print(`Run ${runId}: ${cells.length} pending`);
  const suite = suiteDir(spec.suite);
  const queue = cells.values();
  async function worker() {
    for (const cell of queue) {
      const key = trialKey(cell);
      const c = cases.find((c) => c.id === cell.caseId);
      const variant = variants.find((v) => v.id === cell.variantId);
      if (!c || !variant) {
        throw Error("Invalid matrix cell");
      }
      if (limits.skip(variant.model)) {
        continue;
      }
      meter?.limit.before(meter.prices.get(cell.variantId) ?? 0);
      const finish = job?.start({ case: c.id, model: variant.model, variant: variant.id });
      const start = performance.now();
      let outcome: TrialOutcome;
      let checks: Array<Check> = [];
      try {
        const w = workspace(office, suite, runId, "cell", c);
        try {
          const result = await invoke(office, w.dir, variant, c.prompt, timeout, limits.block);
          outcome = capture(result, (body) => storage.artifact(key, "output", body));
          if (outcome.status === "completed") {
            const diff = w.diff();
            if (diff) {
              outcome.diffPath = storage.artifact(key, "diff", diff);
            }
            checks = await runChecks(
              c.checks,
              key,
              w.dir,
              storage.path(outcome.outputPath),
              join(suite, "checks"),
            );
          }
        } finally {
          w.cleanup();
        }
      } catch (error) {
        outcome = {
          status: "failed",
          exitCode: null,
          wallMs: Math.round(performance.now() - start),
          stderrTail: String(error).slice(-4096),
        };
      }
      storage.saveTrial({ ...cell, outcome }, checks);
      finish?.(
        outcome.status === "timed_out" ? "failed" : outcome.status,
        outcome.status === "completed" ? outcome.metrics : undefined,
      );
      print(`${key}: ${outcome.status}`);
      if (outcome.status === "completed") {
        meter?.limit.record(outcome.metrics);
      } else {
        process.exitCode = 1;
        if (meter) {
          return;
        }
      }
    }
  }
  const results = await Promise.allSettled(
    Array.from({ length: Math.min(concurrency, cells.length) }, worker),
  );
  for (const r of results) {
    if (r.status === "rejected") {
      if (BudgetStop.is(r.reason)) {
        storage.releaseUnstartedCells();
      }
      throw r.reason;
    }
  }
}
async function runIncrement(names: string, budget: number, dry: boolean) {
  const ids = unique(names.split(",").map(id), (v) => v);
  job?.plan({ questions: ids, budgetUsd: budget });
  const { plan, suites } = increment(root, ids, budget);
  job?.plan({
    estimatedUsd: plan.estUsd,
    cells: plan.cells,
    votes: plan.groups.reduce((n, g) => n + g.judges.length, 0),
  });
  print(JSON.stringify(plan, null, 2));
  if (plan.estUsd === null) {
    throw Error("Insufficient price history to budget a complete comparison.");
  }
  if (!plan.cells) {
    return;
  }
  const timeout = positive(Number(process.env.OFFICE_EVALS_DEFAULT_TIMEOUT ?? 600), "timeout");
  const batches = plan.groups.map((group) => {
    const suite = suites.find((s) => s.questions[0].selector.suite === group.suite);
    const c = suite?.catalog.cases.find((c) => c.id === group.caseId);
    if (!suite || !c) {
      throw Error("Unknown planned suite or case");
    }
    const variants = group.cells.map((cell) => {
      const v = suite.catalog.variants.find((v) => v.id === cell.variantId);
      if (!v) {
        throw Error("Missing planned variant");
      }
      validateEnvironment(office, v.environment);
      return v;
    });
    const panels = [...Map.groupBy(group.judges, (j) => j.panel)].map(([key, charges]) => ({
      ...panel(key),
      charges,
    }));
    const spec: RunSpec = {
      suite: group.suite,
      questions: [...new Set(group.cells.flatMap((c) => c.questions))],
      cases: [pinCase(office, suiteDir(group.suite), c)],
      variants,
      cells: group.cells.map(({ caseId, variantId, rep }) => ({ caseId, variantId, rep })),
      reps: 1,
      timeout,
    };
    return { group, spec, panels };
  });
  if (dry) {
    return;
  }
  const limit = spendingLimit(budget);
  for (const { spec, group, panels } of batches) {
    limit.before(group.estUsd);
    const runId = id(`${Date.now()}-${crypto.randomUUID().slice(0, 8)}`);
    const storage = store(root, runId);
    await run(
      storage,
      runId,
      spec,
      {},
      { limit, prices: new Map(group.cells.map((c) => [c.variantId, c.subject.usd])) },
    );
    if (limits.stops.size || process.exitCode) {
      return;
    }
    for (const { value, reference, charges } of panels) {
      const count = await grade(
        office,
        storage,
        value,
        reference,
        1,
        timeout,
        limits,
        {
          limit,
          prices: new Map(charges.map((j) => [j.judge, j.usd])),
          variants: new Set(charges[0].variants),
        },
        job,
      );
      print(`Recorded ${count} grades for ${value.id}`);
      if (limits.stops.size) {
        return;
      }
    }
  }
}
async function main() {
  const {
    positionals: [command, target, ...rest],
    values: o,
  } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      host: { type: "string" },
      port: { type: "string" },
      "base-path": { type: "string" },
      "web-dir": { type: "string" },
      budget: { type: "string" },
      question: { type: "string" },
      variants: { type: "string" },
      suite: { type: "string" },
      runs: { type: "string" },
      variant: { type: "string" },
      panel: { type: "string" },
      case: { type: "string" },
      reps: { type: "string" },
      timeout: { type: "string" },
      concurrency: { type: "string" },
      "dry-run": { type: "boolean" },
      resume: { type: "string" },
      "process-ref": { type: "string" },
      seed: { type: "string" },
      format: { type: "string" },
      promote: { type: "boolean" },
    },
  });
  if (o.help) {
    print(help);
    return;
  }
  const allowed = {
    questions: "format",
    validate: "variants panel",
    run:
      o.budget !== undefined
        ? "question budget dry-run"
        : o.resume !== undefined
          ? "resume case variant concurrency timeout dry-run"
          : "question variants reps case variant concurrency timeout dry-run",
    grade: "panel process-ref seed dry-run",
    report: "panel format promote",
    audit: "suite runs format",
    serve: "host port base-path web-dir",
  };
  if (
    !(
      command === "questions" ||
      command === "serve" ||
      command === "audit" ||
      command === "report" ||
      command === "validate" ||
      command === "grade" ||
      command === "run"
    ) ||
    rest.length ||
    (command !== "questions" &&
      (command === "serve" ||
      command === "audit" ||
      o.resume !== undefined ||
      o.budget !== undefined
        ? target !== undefined
        : !target))
  ) {
    throw Error(help);
  }
  for (const flag of Object.keys(o)) {
    if (!allowed[command].split(" ").includes(flag)) {
      throw Error(`Unexpected --${flag} for ${command}`);
    }
  }
  if ((command === "run" || command === "grade") && !o["dry-run"]) {
    job = startJob(root, command);
  }
  if (command === "serve") {
    const port = o.port ?? process.env.OFFICE_EVALS_PORT;
    if (port !== undefined && (!/^\d+$/.test(port) || Number(port) > 65_535)) {
      throw Error("Expected a port between 0 and 65535");
    }
    const server = startEvalServer({
      host: o.host,
      port: port === undefined ? undefined : Number(port),
      basePath: o["base-path"],
      webDir: o["web-dir"] ?? process.env.OFFICE_EVALS_WEB_DIR,
      officeDir: office,
    });
    print(`Serving office evaluations at ${new URL(o["base-path"] || "/", server.url).href}`);
    return;
  }
  const format = o.format ?? "md";
  if (format !== "md" && format !== "json") {
    throw Error("Expected md or json");
  }
  if (command === "questions") {
    const details = questionDetails(root, target === undefined ? undefined : id(target));
    if (target && !details.length) {
      throw Error("Unknown question");
    }
    print(
      format === "json"
        ? JSON.stringify(target ? details[0] : details.map(questionSummary), null, 2)
        : formatQuestions(details, !!target),
    );
    return;
  }
  if (command === "audit") {
    const filter = o.suite === undefined ? undefined : id(o.suite);
    const runs =
      o.runs === undefined ? listRuns(root) : unique(o.runs.split(",").map(id), (v) => v);
    const summary = audit(loadRuns(root, runs, filter));
    print(format === "md" ? formatAuditMarkdown(summary) : formatAuditJson(summary));
    return;
  }
  if (command === "report") {
    const storage = store(root, id(target));
    const [snapshot] = loadRuns(root, [id(target)]);
    const report = aggregateRun(
      snapshot.trials,
      snapshot.checks,
      snapshot.grades,
      o.panel === undefined ? undefined : id(o.panel),
      snapshot.panels,
    );
    const body = format === "md" ? formatMarkdownReport(report) : formatJsonReport(report);
    if (o.promote) {
      storage.promote(format, body + "\n");
    }
    print(body);
    return;
  }
  if (o.budget !== undefined) {
    if (!o.question || !/^\d+(?:\.\d+)?$/.test(o.budget)) {
      throw Error("Expected --question and a positive decimal --budget");
    }
    return runIncrement(o.question, Number(o.budget), !!o["dry-run"]);
  }
  if (o.resume !== undefined) {
    const runId = id(o.resume);
    const storage = store(root, runId);
    return run(storage, runId, storage.spec(), o);
  }
  const timeout = positive(
    Number(o.timeout ?? process.env.OFFICE_EVALS_DEFAULT_TIMEOUT ?? 600),
    "timeout",
  );
  if (command === "grade") {
    const p = panel(o.panel, o["process-ref"]);
    const seed = Number(o.seed ?? 1);
    if (!Number.isSafeInteger(seed)) {
      throw Error("Expected integer seed");
    }
    if (o["dry-run"]) {
      const storage = store(root, id(target));
      const priceRequest = judgePrices(loadRuns(root, listRuns(root), storage.spec().suite));
      print(
        JSON.stringify(
          [...pendingGrades(office, storage, p.value, p.reference, seed)].map(
            ({ plan, c, bundle }) => ({
              caseId: c.id,
              judge: plan.judge,
              seed: plan.seed,
              candidates: bundle.candidates.length,
              estimate: priceRequest(plan.judge.model, bundle.candidates.length) ?? null,
              answerKeyVersion: plan.answerKeyVersion,
            }),
          ),
        ),
      );
      return;
    }
    const storage = store(root, id(target));
    const spec = storage.spec();
    job?.plan({
      runId: id(target),
      panel: p.value.id,
      suite: spec.suite,
      questions: spec.questions,
    });
    print(
      `Recorded ${await grade(office, storage, p.value, p.reference, seed, timeout, limits, undefined, job)} grades`,
    );
    return;
  }
  const suite = id(target);
  const dir = suiteDir(suite);
  const files = readdirSync(join(dir, "cases"))
    .filter((f) => f.endsWith(".yaml"))
    .sort();
  if (!files.length) {
    throw Error("Suite has no cases");
  }
  const cases = unique(
    files.map((file) => pinCase(office, dir, load(join(dir, "cases", file), parseCase))),
    (c) => c.id,
  );
  const variants = unique(
    o.variants === undefined
      ? []
      : o.variants.split(",").map((name) => named("variants", name, parseVariant)),
    (v) => v.id,
  );
  for (const v of variants) {
    validateEnvironment(office, v.environment);
  }
  if (command === "validate") {
    if (o.panel !== undefined) {
      panel(o.panel);
    }
    print(`Valid: ${cases.length} cases, ${variants.length} variants`);
    return;
  }
  if (!variants.length) {
    throw Error("Expected --variants");
  }
  const question = o.question === undefined ? undefined : id(o.question);
  if (question) {
    const [q] = questions(root, question);
    if (
      !q ||
      q.references ||
      q.selector.suite !== suite ||
      select(variants, o.variant).some((v) => !matches(q, v)) ||
      select(cases, o.case).some((c) => !includesCase(q, c))
    ) {
      throw Error("Unknown question or selection outside question");
    }
  }
  const runId = id(`${Date.now()}-${crypto.randomUUID().slice(0, 8)}`);
  const reps = positive(Number(o.reps ?? 1), "reps");
  const next = nextReps(loadRuns(root, listRuns(root), suite));
  const cells = planMatrix(select(cases, o.case), select(variants, o.variant), reps, []).map(
    (c) => ({ ...c, rep: next(c.caseId, c.variantId) + c.rep - 1 }),
  );
  await run(
    store(root, runId),
    runId,
    { questions: question ? [question] : [], cells, suite, cases, variants, reps, timeout },
    o,
  );
}
try {
  await main();
} catch (error) {
  process.stderr.write((error instanceof Error ? error.message : String(error)) + "\n");
  process.exitCode = BudgetStop.is(error) ? 4 : 1;
} finally {
  for (const [provider, stop] of limits.stops) {
    const unit = process.argv[2] === "grade" ? "votes" : "cells";
    process.stderr.write(
      `Quota exhausted: provider ${provider}, model ${stop.model}; skipped ${stop.skipped} ${unit}. Await owner approval before resuming.\n`,
    );
    process.exitCode = 3;
  }
  job?.end(
    limits.stops.size
      ? "quota_exhausted"
      : process.exitCode === 4
        ? "budget_stopped"
        : process.exitCode
          ? "failed"
          : "completed",
  );
}
