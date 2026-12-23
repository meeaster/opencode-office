import { recordRules, evidenceCheck } from "./adapters/evidence.ts";
import { auditCommand } from "./adapters/audits.ts";
import { processReference } from "./adapters/paths.ts";
import { loadReferences, referenceRequests, referenceSplit } from "./adapters/references.ts";
import { reservation } from "./core/reservations.ts";
import { referenceReport } from "./adapters/reference-report.ts";
import { atomic, privateHolds } from "./adapters/store.ts";
import { exclusion, requiredJudges } from "./core/votes.ts";
import { claimReferencePass, checkPlan, claimPlan, PlanMismatch } from "./adapters/approval.ts";
import { caseRevision, sha256 } from "./core/identity.ts";
import { promptVersion } from "./core/blind.ts";
import { jobOutcome } from "./core/jobs.ts";
import { summarizeSessionTree } from "./core/metrics.ts";
import { createInterface } from "node:readline/promises";
import { releaseQuota, quotaReleases } from "./adapters/store.ts";
import { redact, safeOutput } from "./adapters/redaction.ts";
import { openAttempt, recordKilled } from "./adapters/attempts.ts";
import { sweepContainers } from "./adapters/container.ts";
import { jobLifetime, sweepOrphans } from "./adapters/lifecycle.ts";
import { rollup } from "./core/costs.ts";
import {
  resourcePreview,
  experiment,
  guidance,
  reservations,
  withResources,
} from "./adapters/resources.ts";
import type { Resources } from "./adapters/resources.ts";
import { sampler, reviewLimit, providerLimit } from "./adapters/machine.ts";
import type { Task } from "./adapters/dispatch.ts";
import { dispatcher } from "./adapters/dispatch.ts";
import { trackRoom, roomReport } from "./adapters/room.ts";
import { ReserveStop } from "./core/room.ts";
let tracker: Awaited<ReturnType<typeof trackRoom>> | undefined;
let judgeFailures = 0;
let plannedStops: Set<string> | undefined;
import { pairVotes, comparisonPlan, comparisonPrompt, link, pairKey } from "./core/pairs.ts";
import { matchups } from "./core/quality.ts";
import { counts } from "./core/lens-sessions.ts";
import { listwiseMatches, listwiseRequest } from "./core/listwise.ts";
import type { Row } from "./core/questions.ts";
import { select } from "./core/questions.ts";
import { pricingContext } from "./adapters/pricing.ts";
import type { PendingGrade } from "./adapters/judges.ts";
import { BudgetStop, spendingLimit } from "./core/budget.ts";
import { planner, questionPlan } from "./core/increment.ts";
import { evalCases, reportRun, questionInputs, questionDetails } from "./adapters/questions.ts";
import { formatQuestions, summary as questionSummary } from "./core/questions.ts";
import { exhaustedProviders, providerOf, providerLimits } from "./core/quota.ts";
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { id, parseCase, parsePanel, parseVariant, positive, unique, yaml } from "./core/parse.ts";
import { pendingCells, trialKey } from "./core/matrix.ts";
import type { Case, RunSpec, Trial, TrialOutcome, Check, Id } from "./core/types.ts";
import { aggregateRun, formatMarkdownReport, formatJsonReport } from "./core/report.ts";
import { questionVotes, audit, formatAuditJson, formatAuditMarkdown } from "./core/audit.ts";
import { startEvalServer } from "./adapters/server.ts";
import { forecast, wallTime } from "./core/timing.ts";
import type { TimedItem } from "./core/timing.ts";
import { loadAuditRuns, startJob, listRuns, loadRuns, store } from "./adapters/store.ts";
import type { JobWriter, Store } from "./adapters/store.ts";
import { checksDigest, pinCase, sealCase, workspace } from "./adapters/workspace.ts";
import type { Launch } from "./adapters/opencode.ts";
import type { Variant } from "./core/types.ts";
import { capture, invoke, resolveLaunch, validateEnvironment } from "./adapters/opencode.ts";
import { runChecks } from "./adapters/checks.ts";
import { judgeExecutor } from "./adapters/judge-executor.ts";
import { grade, pendingGrades } from "./adapters/judges.ts";
import {
  acceptMentions,
  buildSnapshots,
  judgeBuilds,
  keeper,
  lensSessions,
  proveSession,
  saveSession,
  sessionRequests,
  stillNeeded,
} from "./adapters/lenses.ts";
import type { SessionRequest } from "./adapters/lenses.ts";
import { formatBuildResults, isBuildQuestion } from "./core/build-results.ts";
import {
  buildLaunch,
  buildRunner,
  isBuild,
  requireImageVersions,
  judgeLaunch,
  requireSignIn,
  validateBuild,
} from "./adapters/builds.ts";
import type { BuildCase, BuildRunner } from "./adapters/builds.ts";
import { checksRevision, needsLook } from "./core/builds.ts";
import type { BuildRecord } from "./core/builds.ts";

function diagnostic(value: string) {
  process.stderr.write(redact(value));
}
function print(line: string) {
  process.stdout.write(safeOutput(line) + "\n");
}
const limits = providerLimits();
let job: JobWriter | undefined;
let lifetime: ReturnType<typeof jobLifetime> | undefined;
const help = `office-eval validate <experiment> [--variants v1,v2] [--panel name]
office-eval run [experiment] [--question id,...] [--case id] [--variants id,...] [--judges provider/model#effort,...] [--budget USD] [--reps N] [--concurrency N] [--timeout S] [--dry-run | --plan ID]
office-eval run --resume <run-id> [--case id] [--variants id,...] [--concurrency N] [--timeout S] [--budget USD] [--dry-run | --plan ID]
office-eval grade --pairwise --question id,... [--panel name] [--case id] [--variants id,...] [--seed N] [--allow-peak-price] [--only-keys key,...] [--skip-keys key,...] [--judges provider/model#effort,...] [--budget USD] [--dry-run | --plan ID]
office-eval grade --listwise --question id [--case id] [--judges provider/model#effort,...] [--seed N] [--bootstrap-usd USD] [--budget USD] [--dry-run | --plan ID]
office-eval grade --lenses --question id [--case id] [--only-keys key,...] [--timeout S] [--bootstrap-usd USD] [--budget USD] [--dry-run | --plan ID]
office-eval grade <run-id> [--panel name] [--judges provider/model#effort,...] [--case id] [--variants id,...] [--budget USD] [--process-ref path] [--seed N] [--dry-run | --plan ID]
office-eval check <experiment> --case id (--patch FILE | --unmodified)
office-eval check <run-id> [--case id] (rerun the current checks on saved builds; no model requests)
office-eval check <run-id> --accept trial-key (you looked at a patch that names the checks and it is fine)
office-eval check <run-id> --reproductions [--case id] (rerun judges' reproductions that have no result yet; no model requests)
office-eval report <run-id> [--panel name] [--format md|json] [--promote]
office-eval audit [--eval <experiment>] [--runs <id1,id2,...>] [--format md|json]
office-eval audits list | show ID [--format md|json]
office-eval audits create|propose|decide|backfill|finish|recheck ID --input FILE [--format md|json]
office-eval reference <experiment> [--pass ID] [--split dev|holdout|all] --panel name [--budget USD] (--dry-run | --plan ID)\noffice-eval reference-report <experiment> [--split dev|holdout|all] --result RUN
office-eval questions [id] [--format md|json]
office-eval room
office-eval evidence-check [--record-rules | --acknowledge-legacy] [--format json|md]
office-eval release-quota <provider> (owner only)
office-eval serve [--host 127.0.0.1] [--port 8789] [--base-path /evals] [--web-dir <path>]
A run is a batch of trials for one experiment. Each trial uses one case, setup and repetition.
--variants selects setup IDs. A grade assesses output; a question applies its decision rule across runs.
Live run, grade and reference require --budget USD and --plan ID. Preview with --dry-run.\nExit 6: absent or changed plan. Stop and compare a fresh preview with the authorized work.
First comparison: --bootstrap-usd USD per unpriced review or ordinary judge request
requires --budget, --case and one repetition. Estimates are unobserved.
Exit 5: reserve_stopped. Subscription reserve protected.
Exit 4: budget_stopped. Completed work is retained. Preview the next increment before continuing.
Exit 3: quota exhausted. New requests stop. Only resume or regrade after owner approval.`;
const office = resolve(process.env.OFFICE_DIR || process.cwd());
const root = join(office, "evals");
const evalDir = (evalId: Id) => join(root, "definitions", evalId);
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
  return { value, reference: path ? processReference(root, path) : "" };
}
const library = () => buildSnapshots(root, loadRuns(root, listRuns(root)));
function buildQuestion(key: Id) {
  const [
    {
      questions: [q],
      catalog,
    },
  ] = questionInputs(root, [key]);
  if (!isBuildQuestion(q, catalog.cases)) {
    throw Error("Lens reviews require a question about feature builds");
  }
  return { q, catalog };
}
function refuseBuildQuestions(inputs: ReturnType<typeof questionInputs>) {
  for (const { questions, catalog } of inputs) {
    for (const q of questions) {
      if (isBuildQuestion(q, catalog.cases)) {
        throw Error(
          `${q.id} is about feature builds. Run them with \`run ${q.selector.eval} --variants\`, then use \`grade --lenses\`.`,
        );
      }
    }
  }
}
// Room checks may await the network. Refresh shared state afterwards, at the queue boundary.
function dispatchHistory(model: string) {
  const runs = library();
  if (
    exhaustedProviders(runs, quotaReleases(root), Date.now(), privateHolds(root)).has(
      providerOf(model),
    )
  ) {
    limits.block(model);
  }
  if (!limits.stops.size && !lifetime?.signal.aborted) {
    return runs;
  }
}
function savedReview(row: Row) {
  const t = row.trial.outcome;
  if (t.status !== "completed") {
    throw Error("Missing review");
  }
  const read = (path: string) => readFileSync(store(root, row.run).path(path), "utf8");
  return { output: read(t.outputPath), diff: t.diffPath ? read(t.diffPath) : undefined };
}
function rankings(question: Id, history: ReturnType<typeof loadRuns>) {
  const inputs = questionInputs(root, [question]);
  refuseBuildQuestions(inputs);
  const [
    {
      questions: [q],
      catalog,
    },
  ] = inputs;
  const result = listwiseMatches(q, select(q, history, catalog), catalog, history);
  if (!result.supported) {
    throw Error(
      "Listwise grading requires a three-model preference question with all three matchups",
    );
  }
  if (result.corrupt) {
    throw Error("Unreadable listwise history; inspect before grading");
  }
  return { ...result, q, catalog };
}
/** A killed command can't clean up after itself or say what it left, so the next one does. */
async function afterKill() {
  sweepOrphans();
  let left = 0;
  try {
    left = await sweepContainers(false);
  } catch {
    // Work without builds doesn't need Docker. A build reports the problem itself.
  }
  if (left) {
    diagnostic(`${left} containers, networks or images of a killed run couldn't be removed.\n`);
  }
  for (const attempt of recordKilled(root)) {
    diagnostic(attempt + "\n");
  }
}
async function run(
  storage: Store,
  runId: Id,
  spec: RunSpec,
  limit: ReturnType<typeof spendingLimit>,
  prices: Map<string, number | null>,
  fresh: boolean,
  launches: ReadonlyMap<Variant, Launch>,
  dispatch: ReturnType<typeof dispatcher>,
  builder: BuildRunner,
  requirements: ReturnType<typeof experiment>["resources"],
) {
  const { cases, variants, cells, timeout } = spec;
  print(`Run ${runId}: ${cells.length} pending`);
  const definitionDir = evalDir(spec.eval);
  const tasks = cells.map((cell): Task => {
    const key = trialKey(cell);
    const c = cases.find((c) => c.id === cell.caseId);
    const variant = variants.find((v) => v.id === cell.variantId);
    if (!c || !variant) {
      throw Error("Invalid matrix cell");
    }
    const resources = requirements("review", c);
    return {
      resources,
      model: variant.model,
      builder: variant.builder,
      reservedUsd: prices.get(key) ?? null,
      start: async () => {
        using _reservation = await tracker?.start(variant.model, "review", 1);
        using _builderReservation = variant.builder
          ? await tracker?.start(variant.builder, "review", 1)
          : undefined;
        if (variant.builder && !dispatchHistory(variant.builder)) {
          return;
        }
        const current = dispatchHistory(variant.model)?.find((r) => r.runId === runId);
        if (
          !current ||
          !pendingCells(current.spec, current.trials, {}).some((c) => trialKey(c) === key)
        ) {
          return;
        }
        const finish = job?.start({ case: c.id, model: variant.model, variant: variant.id });
        const start = performance.now();
        let outcome: TrialOutcome;
        let usage: TrialOutcome["metrics"];
        let answered: Trial["answered"];
        let checks: Array<Check> = [];
        let built: { task: BuildCase; build: BuildRecord } | undefined;
        let settled = () => {};
        try {
          if (isBuild(c)) {
            const launch = launches.get(variant);
            if (!launch) {
              throw Error("Missing build launch");
            }
            const result = await builder.build(
              definitionDir,
              c,
              variant,
              launch,
              key,
              storage,
              ({ trial, build }) => {
                settled = openAttempt(root, runId, { trial: { ...cell, ...trial }, build });
              },
              limits.block,
              dispatch.halve,
              finish?.observe,
              resources,
            );
            outcome = result.outcome;
            built = { task: withResources(c, resources), build: result.build };
            if (variant.builder) {
              const roles = result.build.roles;
              const versions = (answer: typeof result.build.model | undefined) =>
                answer?.answered.map((a) => a.model).join(", ") || "unknown";
              diagnostic(
                `${key}: orchestrator ${versions(result.build.model)}; builder ${versions(roles?.builder)}; ${roles?.violation ?? (roles ? "roles verified" : "roles unverified")}\n`,
              );
              if (roles?.shellChanges?.length) {
                diagnostic(
                  `${key}: review ${roles.shellChanges.length} shell change(s) in the saved build\n`,
                );
              }
            }
            if (result.fault) {
              diagnostic(`${key}: ${result.fault}\n`);
            }
          } else {
            const w = workspace(office, definitionDir, runId, "cell", c);
            try {
              const result = await invoke(
                office,
                w.dir,
                variant,
                c.prompt,
                timeout,
                limits.block,
                finish?.observe,
                dispatch.halve,
                lifetime?.signal,
                launches.get(variant),
              );
              usage = result.metrics;
              answered = result.answered;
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
                  join(definitionDir, "checks"),
                  lifetime?.signal,
                );
              }
            } finally {
              w.cleanup();
            }
          }
        } catch (error) {
          if (isBuild(c)) {
            diagnostic(`${key}: ${error instanceof Error ? error.message : String(error)}\n`);
            // What it was opened with stays, so the next command records what may have been paid.
            settled = () => {};
          }
          outcome = {
            status: "failed",
            exitCode: null,
            metrics: usage && {
              ...usage,
              partial: true,
              partialReasons: [...usage.partialReasons, "Postprocessing failed"],
            },
            wallMs: Math.round(performance.now() - start),
            reason: lifetime?.signal.aborted ? "interrupted" : "runner_error",
          };
        }
        if (lifetime?.signal.aborted && outcome.status === "completed" && !built) {
          outcome = { ...outcome, status: "failed", reason: "interrupted", exitCode: null };
          checks = [];
        }
        storage.saveTrial({ ...cell, answered, outcome }, checks);
        settled();
        // The paid work is already on record, so an interrupted check never repeats a build.
        if (built && outcome.status !== "quota_exhausted" && !lifetime?.signal.aborted) {
          const saved = await builder.checkSaved(definitionDir, built.task, built.build, storage);
          const passed = saved.checks.filter((v) => v.status === "passed").length;
          print(`${key}: ${passed} of ${saved.checks.length} checks passed`);
          if (needsLook(saved)) {
            const [{ path, line }] = saved.mentions;
            print(
              `${key}: not counted yet, because ${path}:${line} names the checks. If that is harmless: office-eval check ${runId} --accept ${key}`,
            );
          }
        }
        finish?.(
          outcome.status === "timed_out"
            ? "failed"
            : outcome.status === "quota_exhausted"
              ? "quota_stopped"
              : outcome.status,
          outcome.metrics,
        );
        print(`${key}: ${outcome.status}`);
        if (built && outcome.metrics?.partial !== false) {
          process.exitCode = 1;
          limit.stopUncertain(
            outcome.metrics ?? summarizeSessionTree([], {}),
            prices.get(key) ?? null,
          );
        }
        if (outcome.metrics) {
          limit.record(outcome.metrics);
        }
        if (outcome.status !== "completed") {
          process.exitCode = 1;
          if (!limits.stops.size) {
            throw Error("Review failed");
          }
        }
      },
    };
  });
  try {
    await dispatch.run(tasks, "review");
  } catch (error) {
    if (fresh && (BudgetStop.is(error) || ReserveStop.is(error))) {
      storage.releaseUnstartedCells();
    }
    throw error;
  }
}
type Batch = {
  spec: RunSpec;
  existing?: Id;
  prices: Map<string, number | null>;
  estUsd: number | null;
  panels: Array<
    ReturnType<typeof panel> & {
      charges: Array<{ judge: Id; usd: number; reservedUsd: number; variants: Array<Id> }>;
    }
  >;
  pending?: Array<(PendingGrade | SessionRequest) & { reservedUsd: number | null }>;
};
const minutes = (s: number) => Number((s / 60).toFixed(1));
let estimateTime: ReturnType<typeof wallTime>;
function schedule(
  batches: Array<Batch>,
  workers: number,
  requirements: (spec: RunSpec) => ReturnType<typeof experiment>["resources"],
) {
  const items: Array<
    TimedItem & { builder?: string; resources: Resources; instructions?: string }
  > = [];
  for (const [index, b] of batches.entries()) {
    const stage = index * 2;
    const need = requirements(b.spec);
    for (const cell of b.spec.cells) {
      const variant = b.spec.variants.find((v) => v.id === cell.variantId),
        task = b.spec.cases.find((c) => c.id === cell.caseId);
      if (!variant || !task) {
        throw Error("Missing timed cell");
      }
      const resources = need("review", task);
      items.push({
        resources,
        instructions: task.build && guidance({ ...task.build.limits, ...resources }),
        stage,
        workers,
        role: "review",
        model: variant.model,
        builder: variant.builder,
        case: task.id,
        ...estimateTime({ kind: "review", variant, task }),
      });
    }
    function vote(model: string, caseId: Id, count: number, pair: boolean) {
      items.push({
        resources: need("judge"),
        stage: b.pending ? 1 : stage + 1,
        workers: providerLimit(providerOf(model)),
        role: "judge",
        model,
        case: caseId,
        ...estimateTime({ kind: pair ? "pair" : "judge", model, count, caseId }),
      });
    }
    if (b.pending) {
      for (const r of b.pending) {
        if ("lens" in r) {
          // Review timings say nothing about a judge that works in the code.
          const resources = need("judge", r.c);
          items.push({
            resources,
            instructions: guidance({ ...resources, timeoutSeconds: b.spec.timeout }),
            stage: 1,
            workers: 1,
            role: "judge",
            model: r.plan.judge.model,
            case: r.c.id,
            finish: null,
            basis: "no history",
          });
          continue;
        }
        vote(r.plan.judge.model, r.c.id, Object.keys(r.plan.unblind).length, "pairPrompt" in r);
      }
    } else {
      for (const p of b.panels) {
        for (const charge of p.charges) {
          const judge = p.value.judges.find((j) => j.id === charge.judge);
          if (!judge) {
            throw Error("Missing timed judge");
          }
          vote(
            judge.model,
            b.spec.cases[0].id,
            b.spec.cells.filter((c) => charge.variants.includes(c.variantId)).length,
            false,
          );
        }
      }
    }
  }
  return items;
}
function previewTime(items: Array<TimedItem>) {
  const { finish } = forecast(items, Date.now(), 0);

  const label = finish
    ? `≈ ${minutes(finish.p50S)} min (${minutes(finish.p10S)}–${minutes(finish.p90S)})`
    : items.length
      ? "Time unavailable"
      : "≈ 0 min (0–0)";
  diagnostic(
    label +
      "\n" +
      items
        .map(
          (i) =>
            `${i.case} ${i.model} ${i.role}: ${i.finish ? `${i.finish.p50S.toFixed(1)}s (${i.finish.p10S.toFixed(1)}–${i.finish.p90S.toFixed(1)})` : "unknown"}; basis: ${i.basis}`,
        )
        .join("\n") +
      "\n",
  );
}

async function execute(
  batches: Array<Batch>,
  work: ReturnType<typeof planner>,
  action: {
    kind: "run" | "grade" | "reference";
    approved?: string;
    caseOrder?: ReturnType<typeof questionPlan>["caseOrder"];
    priorRuns?: Array<Id>;
    pilot?: { pass: Id; folder: string; fingerprint: string; selection: string };
  },
  concurrency: number,
) {
  const { budget, guard } = work;
  if (budget !== null) {
    diagnostic(
      `Budget $${budget}; ${guard.serial ? "bootstrap concurrency 1; " : ""}reserved $${guard.reservedUsd?.toFixed(6) ?? "unknown"}. ${guard.risk}\n`,
    );
  }
  if (guard.serial) {
    concurrency = 1;
  }
  const settings = new Map<Id, ReturnType<typeof experiment>["resources"]>();
  function requirements(spec: RunSpec) {
    let resolve = settings.get(spec.eval);
    if (!resolve) {
      resolve = experiment(evalDir(spec.eval)).resources;
      settings.set(spec.eval, resolve);
    }
    return resolve;
  }
  const items = schedule(batches, concurrency, requirements);
  const config = {
    byKind: {
      review: concurrency,
      // A judge session holds a checkout of every build. This machine has room for one.
      judge:
        guard.serial || batches.some((b) => b.pending?.some((r) => "lens" in r))
          ? 1
          : [...new Set(items.filter((i) => i.role === "judge").map((i) => providerOf(i.model)))],
    },
    byProvider: Object.fromEntries(
      items
        .flatMap((i) => (i.builder ? [i.model, i.builder] : [i.model]))
        .map((model) => {
          const p = providerOf(model);
          return [p, providerLimit(p)];
        }),
    ),
  };
  const preview = resourcePreview(sampler()(), items, config);
  const reviews = new Map<Variant, Launch>();
  for (const { spec } of batches) {
    for (const variant of spec.variants) {
      if (spec.cells.some((c) => c.variantId === variant.id) && !reviews.has(variant)) {
        if (variant.builder && !spec.cases.every(isBuild)) {
          throw Error("A builder requires a feature build");
        }
        reviews.set(
          variant,
          spec.cases.some(isBuild)
            ? buildLaunch(office, variant)
            : resolveLaunch(office, variant.model, variant.environment),
        );
      }
    }
  }
  const inContainer = new Map(
    batches.flatMap((b) =>
      (b.pending ?? []).flatMap((r) =>
        "lens" in r ? [[r.plan.judge.model, judgeLaunch(office, r.plan.judge)] as const] : [],
      ),
    ),
  );
  const judges = new Map(
    [...new Set(items.filter((i) => i.role === "judge").map((i) => i.model))].map((model) => [
      model,
      inContainer.get(model) ?? resolveLaunch(office, model),
    ]),
  );
  const images = new Map<string, () => Promise<void>>();
  const checkImage = (c: Case, launch: Launch | undefined, model: string) => {
    if (isBuild(c) && launch) {
      images.set(JSON.stringify([c.build.image, model]), () =>
        requireImageVersions(c.build.image, launch, model),
      );
    }
  };
  for (const { spec, pending } of batches) {
    for (const { caseId, variantId } of spec.cells) {
      const c = spec.cases.find((v) => v.id === caseId);
      const variant = spec.variants.find((v) => v.id === variantId);
      if (c && variant && isBuild(c)) {
        for (const model of variant.builder ? [variant.model, variant.builder] : [variant.model]) {
          requireSignIn(model, c.build.limits.timeoutSeconds);
          checkImage(c, reviews.get(variant), model);
        }
      }
    }
    for (const r of pending ?? []) {
      if ("lens" in r) {
        requireSignIn(r.plan.judge.model, spec.timeout);
        checkImage(r.c, judges.get(r.plan.judge.model), r.plan.judge.model);
      }
    }
  }
  for (const check of images.values()) {
    await check();
  }
  const planId = checkPlan(
    {
      command: action.kind,
      budget,
      bootstrap: work.filters.bootstrapUsd ?? null,
      limits: config,
      resources: preview.approval,
      caseOrder: action.caseOrder ?? [],
      cases: batches.map((b) =>
        b.spec.cases.map((c) => [caseRevision(c), c, promptVersion(c.rubric)]),
      ),
      variants: batches.map((b) => b.spec.variants.map((v) => [v, reviews.get(v)])),
      judgeConfig: [...judges],
      requests: batches.map((b) => [
        ...(action.priorRuns ? [action.priorRuns] : []),
        ...(action.pilot
          ? [action.pilot.pass, action.pilot.selection, action.pilot.fingerprint]
          : []),
        b.existing,
        b.spec.eval,
        b.spec.questions,
        b.spec.timeout,
        b.spec.cells,
        ...(b.existing && b.spec.cells.length && b.spec.cases.some(isBuild)
          ? // Building again after an interruption needs a new look, even under the same limits.
            [
              store(root, b.existing)
                .builds()
                .map((v) => [v.build.trialKey, v.build.createdAt]),
            ]
          : []),
        b.pending?.map((r) => [
          r.plan,
          r.c,
          "lens" in r
            ? r.lens
            : "pairPrompt" in r
              ? r.pairPrompt
              : "listwise" in r
                ? r.listwise
                : r.bundle,
        ]),
      ]),
      judges: batches.map((b) =>
        b.panels.map((p) => [
          p.value,
          sha256(p.reference),
          p.charges.map((c) => [c.judge, c.variants]),
        ]),
      ),
      reservations: batches.map((b) => [
        b.estUsd,
        [...b.prices],
        b.pending?.map((r) => r.reservedUsd),
        b.panels.map((p) => p.charges.map((c) => [c.usd, c.reservedUsd])),
      ]),
    },
    action.approved,
  );
  if (action.approved === undefined) {
    for (const line of preview.lines) {
      diagnostic(`${line}\n`);
    }
    process.stderr.write(`Plan ID: ${planId}\n`);
    if (!action.pilot) {
      previewTime(items);
    }
    return;
  }
  if (budget === null) {
    throw Error("Live execution requires --budget");
  }
  const planned = batches.map((batch) => ({
    ...batch,
    runId: batch.existing ?? id(`${Date.now()}-${crypto.randomUUID().slice(0, 8)}`),
  }));
  const locks = new Set<string>();
  for (const batch of planned) {
    for (const item of batch.pending ?? []) {
      if ("listwise" in item || "lens" in item) {
        for (const key of Object.values(item.plan.unblind)) {
          locks.add(key.split("/")[0]);
        }
      }
    }
  }
  for (const { runId, existing, spec } of planned) {
    locks.add(runId);
    if (!existing) {
      locks.add("_new-" + sha256(JSON.stringify([spec.eval, spec.cells.map(trialKey).sort()])));
    }
  }
  using _claim = claimPlan(root, planId, locks);
  if (action.priorRuns && JSON.stringify(action.priorRuns) !== JSON.stringify(listRuns(root))) {
    throw new PlanMismatch("Run history changed. Check a new matrix preview.");
  }
  if (action.pilot && items.length) {
    claimReferencePass(action.pilot.folder, action.pilot.pass, planId, planned[0].runId);
  }
  if (!action.pilot) {
    recordRules(root);
  }
  const limit = spendingLimit(budget);
  await using builder = buildRunner(office, lifetime?.signal);
  job = startJob(root, action.kind);
  job.plan({ planId });
  await using executor = judgeExecutor(office, {
    launches: judges,
    quota: limits.block,
    rate: (model) => dispatch.halve(model),
    signal: lifetime?.signal,
  });
  const dispatch = dispatcher(limit, {
    limits: config,
    pressure: () => job?.pressure() ?? [],
    reserve: reservations(),
    event: (b) => {
      if (!b.provider) {
        diagnostic(`Waiting: ${b.reason}\n`);
      }
      job?.backoff(b);
    },
    signal: lifetime?.signal,
    stopped: () => limits.stops.size > 0 || executor.cancelled,
  });

  job?.schedule(items, config);
  job?.plan({
    budgetUsd: budget,
    questions: [...new Set(batches.flatMap((b) => b.spec.questions))],
    cells: batches.reduce((n, b) => n + b.spec.cells.length, 0),
    votes: batches.reduce(
      (n, b) => n + (b.pending?.length ?? b.panels.reduce((m, p) => m + p.charges.length, 0)),
      0,
    ),
    estimatedUsd: batches.some((b) => b.estUsd === null)
      ? null
      : batches.reduce((n, b) => n + (b.estUsd ?? 0), 0),
  });
  if (!items.length && work.stops.size) {
    return;
  }
  const votes: Array<Task> = [];
  for (const { runId, spec, existing, prices, panels, pending } of planned) {
    const storage = action.pilot ? store(action.pilot.folder, runId, root) : store(root, runId);
    if (action.pilot) {
      atomic(
        join(action.pilot.folder, "runs", runId, "pass.json"),
        JSON.stringify({
          planId,
          pass: action.pilot.pass,
          fingerprint: action.pilot.fingerprint,
          panel: panels[0].value,
          split: action.pilot.selection,
        }),
      );
      print("Reference result: " + runId);
    }
    job?.plan({ runId, eval: spec.eval });
    if (!pending) {
      if (!existing) {
        storage.create(spec);
      }
      await run(
        storage,
        runId,
        spec,
        limit,
        prices,
        !existing,
        reviews,
        dispatch,
        builder,
        requirements(spec),
      );
      if (executor.cancelled || limits.stops.size || process.exitCode) {
        return;
      }
    }
    for (const { value, reference, charges } of panels) {
      job?.plan({ panel: value.id });
      const requests =
        pending ??
        [
          ...pendingGrades(spec.cases, storage, value, reference, 1, new Set(charges[0].variants)),
        ].flatMap((item) => {
          const charge = charges.find((j) => j.judge === item.plan.judge.id);
          return charge ? [{ ...item, reservedUsd: charge.reservedUsd }] : [];
        });
      for (const request of requests) {
        const resources = requirements(spec)("judge", request.c);
        votes.push({
          resources,
          model: request.plan.judge.model,
          reservedUsd: request.reservedUsd,
          onCancel: () => {
            const metrics = summarizeSessionTree([], {});
            if ("lens" in request) {
              saveSession(root, request, { status: "interrupted", wallMs: 0, metrics });
            } else if ("listwise" in request) {
              const { method, prompt } = request.listwise;
              storage.saveListwise({
                ...request.plan,
                method,
                prompt,
                status: "interrupted",
                wallMs: 0,
                metrics,
              });
            } else {
              storage.saveAttempt(request.plan, "interrupted", 0, metrics);
            }
          },
          start: async () => {
            const { judge } = request.plan;
            const pair = "pairPrompt" in request;
            using _reservation = await tracker?.start(
              judge.model,
              "vote",
              pair || "lens" in request ? 1 : request.bundle.candidates.length,
            );
            const history = dispatchHistory(judge.model);
            if (!history) {
              return;
            }
            if ("lens" in request) {
              const { q, catalog } = buildQuestion(spec.questions[0]);
              if (!stillNeeded(q, catalog, history, request)) {
                throw new PlanMismatch("Builds or reviews changed; check a fresh preview.");
              }
              const launch = judges.get(judge.model);
              if (!launch) {
                throw Error("Missing judge launch");
              }
              const judged = await judgeBuilds(
                builder,
                root,
                request,
                launch,
                spec.timeout,
                limits,
                limit,
                {
                  rate: (model) => dispatch.halve(model),
                  cancelled: () => !!lifetime?.signal.aborted,
                  warn: diagnostic,
                },
                job,
                resources,
              );
              if (judged === false) {
                judgeFailures++;
              }
              if (judged) {
                print(`Recorded 1 judge session for ${value.id}`);
              }
              return;
            }
            // Only reviews are left, whose plans have draws and packets.
            const { plan } = request;
            if ("listwise" in request) {
              const fresh = rankings(spec.questions[0], history).pending.find(
                (t) => pairKey(t.plan) === pairKey(plan),
              );
              if (
                !fresh ||
                fresh.basis !== request.listwise.basis ||
                JSON.stringify(fresh.attempts) !== JSON.stringify(request.listwise.attempts)
              ) {
                throw new PlanMismatch("Listwise evidence changed; check a fresh preview.");
              }
            }
            const done =
              "listwise" in request
                ? false
                : pair
                  ? history.some((r) =>
                      r.pairs.some((p) => !exclusion(p, plan) && pairKey(p) === pairKey(plan)),
                    )
                  : history
                      .find((r) => r.runId === runId)
                      ?.grades.some((g) => g.draw === plan.draw && !exclusion(g, plan));
            if (done) {
              return;
            }
            const recorded = await grade(
              executor,
              storage,
              request,
              spec.timeout,
              limits,
              limit,
              job,
            );
            if (recorded === false) {
              judgeFailures++;
            }
            if (recorded) {
              print(`Recorded 1 grades for ${value.id}`);
            }
          },
        });
      }
      if (!requests.length) {
        print(`Recorded 0 grades for ${value.id}`);
      }
    }
    if (!pending) {
      await dispatch.run(votes.splice(0), "judge");
      if (limits.stops.size) {
        return;
      }
    }
  }
  await dispatch.run(votes, "judge");
}
function questionBatches(
  evals: ReturnType<typeof questionInputs>,
  plan: ReturnType<typeof questionPlan>,
  timeout: number,
) {
  print(JSON.stringify(plan, null, 2));
  if (plan.estUsd === null) {
    throw Error("Insufficient price history to budget a complete comparison.");
  }
  return plan.groups.map((group) => {
    const definition = evals.find((s) => s.questions[0].selector.eval === group.eval);
    const c = definition?.catalog.cases.find((c) => c.id === group.caseId);
    if (!definition || !c) {
      throw Error("Unknown planned experiment or case");
    }
    const variants = group.cells.map((cell) => {
      const v = definition.catalog.variants.find((v) => v.id === cell.variantId);
      if (!v) {
        throw Error("Missing planned setup");
      }
      return v;
    });
    const panels = [...Map.groupBy(group.judges, (j) => j.panel)].map(([key, charges]) => ({
      ...panel(key),
      charges,
    }));
    const spec: RunSpec = {
      eval: group.eval,
      questions: [...new Set(group.cells.flatMap((c) => c.questions))],
      cases: [sealCase(c)],
      variants,
      cells: group.cells.map(({ caseId, variantId, rep }) => ({ caseId, variantId, rep })),
      reps: 1,
      timeout,
    };
    return {
      spec,
      panels,
      prices: new Map(group.cells.map((c) => [trialKey(c), c.subject.reservedUsd])),
      estUsd: group.estUsd,
    };
  });
}
async function checkBuilds(
  target: Id,
  o: {
    case?: string;
    patch?: string;
    unmodified?: boolean;
    reproductions?: boolean;
    accept?: string;
  },
) {
  if (o.accept !== undefined) {
    if (o.case || o.patch !== undefined || o.unmodified || o.reproductions) {
      throw Error("Use --accept on its own");
    }
    print(JSON.stringify({ accepted: acceptMentions(store(root, target), o.accept) }, null, 2));
    return;
  }
  const only = o.case === undefined ? undefined : id(o.case);
  await using runner = buildRunner(office, lifetime?.signal);
  const tasks = (evalId: Id) =>
    evalCases(root, evalId).filter((c) => (!only || c.id === only) && isBuild(c));
  let passed: boolean;
  if (o.reproductions) {
    if (o.patch !== undefined || o.unmodified) {
      throw Error("Use --reproductions on its own");
    }
    const results = [];
    for (const s of lensSessions(root, target)) {
      if (counts(s) && (!only || s.caseId === only) && !lifetime?.signal.aborted) {
        results.push({
          session: s.session,
          proofs: await proveSession(runner, root, s, diagnostic),
        });
      }
    }
    print(JSON.stringify(results, null, 2));
    return;
  }
  if (o.patch !== undefined || o.unmodified) {
    if (!only || (o.patch !== undefined && o.unmodified)) {
      throw Error("Expected --case and either --patch or --unmodified");
    }
    const c = tasks(target).find(isBuild);
    if (!c) {
      throw Error("Unknown build case");
    }
    const result = await runner.check(
      evalDir(target),
      c,
      o.patch === undefined ? null : readFileSync(o.patch),
    );
    print(JSON.stringify({ checksRevision: checksRevision(c.build), ...result }, null, 2));
    passed =
      !result.mentions.length && result.checks.every((v) => !v.essential || v.status === "passed");
  } else {
    const storage = store(root, target);
    const current = tasks(storage.spec().eval).filter(isBuild);
    const results = [];
    for (const { build } of storage.builds()) {
      const c = current.find((c) => caseRevision(c) === build.inputs.caseRevision);
      if (c && !lifetime?.signal.aborted) {
        results.push(await runner.checkSaved(evalDir(storage.spec().eval), c, build, storage));
      }
    }
    if (!results.length) {
      throw Error("No saved builds match the current cases");
    }
    print(JSON.stringify(results, null, 2));
    passed = results.every(
      (r) => !needsLook(r) && r.checks.every((v) => !v.essential || v.status === "passed"),
    );
  }
  if (!passed) {
    process.exitCode = 1;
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
      pass: { type: "string" },
      split: { type: "string" },
      result: { type: "string" },
      group: { type: "string" },
      setting: { type: "string" },
      choice: { type: "string" },
      note: { type: "string" },
      help: { type: "boolean", short: "h" },
      host: { type: "string" },
      port: { type: "string" },
      "base-path": { type: "string" },
      "web-dir": { type: "string" },
      plan: { type: "string" },
      budget: { type: "string" },
      "bootstrap-usd": { type: "string" },
      patch: { type: "string" },
      unmodified: { type: "boolean" },
      question: { type: "string" },
      variants: { type: "string" },
      eval: { type: "string" },
      runs: { type: "string" },
      judges: { type: "string" },
      pairwise: { type: "boolean" },
      listwise: { type: "boolean" },
      lenses: { type: "boolean" },
      reproductions: { type: "boolean" },
      accept: { type: "string" },
      "allow-peak-price": { type: "boolean" },
      panel: { type: "string" },
      case: { type: "string" },
      reps: { type: "string" },
      timeout: { type: "string" },
      concurrency: { type: "string" },
      "dry-run": { type: "boolean" },
      resume: { type: "string" },
      "process-ref": { type: "string" },
      "only-keys": { type: "string" },
      "skip-keys": { type: "string" },
      seed: { type: "string" },
      format: { type: "string" },
      input: { type: "string" },
      promote: { type: "boolean" },
      "record-rules": { type: "boolean" },
      "acknowledge-legacy": { type: "boolean" },
    },
  });
  if (o.help) {
    print(help);
    return;
  }
  const allowed = {
    room: "",
    questions: "format",
    validate: "variants panel",
    run:
      o.resume !== undefined
        ? "resume case variants budget bootstrap-usd concurrency timeout dry-run plan"
        : "question variants reps case judges budget bootstrap-usd concurrency timeout dry-run plan",
    "release-quota": "",
    grade: o.lenses
      ? "lenses question case budget bootstrap-usd only-keys timeout dry-run plan"
      : o.listwise
        ? "listwise question judges case budget bootstrap-usd seed dry-run plan"
        : o.pairwise
          ? "pairwise panel allow-peak-price question judges case variants budget seed only-keys skip-keys dry-run plan"
          : "panel judges case variants budget bootstrap-usd process-ref seed dry-run plan",
    check: "case patch unmodified reproductions accept",
    report: "panel format promote",
    audit: "eval runs format",
    audits: "input format",
    "evidence-check": "format record-rules acknowledge-legacy",
    reference: "pass panel split budget dry-run plan",
    "reference-report": "split result",
    serve: "host port base-path web-dir",
  };
  if (
    !(
      command === "release-quota" ||
      command === "room" ||
      command === "reference-report" ||
      command === "audits" ||
      command === "evidence-check" ||
      command === "reference" ||
      command === "questions" ||
      command === "serve" ||
      command === "audit" ||
      command === "report" ||
      command === "validate" ||
      command === "check" ||
      command === "grade" ||
      command === "run"
    ) ||
    (command === "audits" ? rest.length > 1 : rest.length > 0) ||
    (command === "run"
      ? o.resume !== undefined && target !== undefined
      : command !== "questions" &&
        (command === "room" ||
        command === "evidence-check" ||
        command === "serve" ||
        command === "audit" ||
        (command === "grade" && (o.pairwise || o.listwise || o.lenses))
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
  if (
    o["bootstrap-usd"] !== undefined &&
    (!o.budget || !o.case || !/^\d+(?:\.\d+)?$/.test(o["bootstrap-usd"]))
  ) {
    throw Error("--bootstrap-usd requires --budget, --case and a positive USD estimate");
  }
  if (o["allow-peak-price"] && (!o["only-keys"] || !o.budget || !o.judges)) {
    throw Error("--allow-peak-price requires --only-keys, --judges and --budget");
  }
  if ((command === "run" || command === "grade" || command === "reference") && !o["dry-run"]) {
    if (!o.budget) {
      throw Error("Live run, grade and reference require --budget USD");
    }
    if (!o.plan) {
      throw new PlanMismatch(
        "Live run, grade and reference require --plan ID from a checked --dry-run",
      );
    }
    lifetime = jobLifetime();
  }
  if (o.plan !== undefined && o["dry-run"]) {
    throw Error("Use --dry-run or --plan, not both");
  }
  if (command === "release-quota") {
    const provider = id(target);
    if (!process.stdin.isTTY || !process.stderr.isTTY) {
      throw Error("Quota release requires interactive terminal confirmation");
    }
    const terminal = createInterface({ input: process.stdin, output: process.stderr });
    try {
      const answer = await terminal.question(`Type ${provider} to release its quota hold: `);
      if (answer !== provider) {
        throw Error("Quota release cancelled");
      }
      recordRules(root);
      print(JSON.stringify(releaseQuota(root, provider)));
    } finally {
      terminal.close();
    }
    return;
  }
  if (command === "room") {
    print(JSON.stringify(await roomReport(root), null, 2));
    return;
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
    print(`Serving Office Evals at ${new URL(o["base-path"] || "/", server.url).href}`);
    return;
  }
  const format = o.format ?? "md";
  if (format !== "md" && format !== "json") {
    throw Error("Expected md or json");
  }
  if (command === "evidence-check") {
    if (o["record-rules"] && o["acknowledge-legacy"]) {
      throw Error("Choose one evidence write mode");
    }
    const report = evidenceCheck(
      root,
      o["record-rules"] ? "record" : o["acknowledge-legacy"] ? "legacy" : "read",
    );
    print(
      format === "json"
        ? JSON.stringify(report, null, 2)
        : [
            report.warning || "No unexplained retirement",
            ...Object.entries(report.counts).map(
              ([kind, counts]) =>
                kind +
                ": " +
                Object.entries(counts)
                  .map(([reason, n]) => reason + " " + n)
                  .join(", "),
            ),
            report.legacy
              ? "Legacy exclusions: " + String(report.legacy.exclusions)
              : "Legacy exclusions have not been acknowledged",
          ].join("\n"),
    );
    if (report.warning) {
      process.exitCode = 1;
    }
    return;
  }
  if (command === "audits") {
    print(auditCommand(root, target, rest[0], o.input, format));
    return;
  }
  if (command === "reference-report") {
    const run = id(o.result);
    const set = loadReferences(root, id(target), referenceSplit(o.split), "report:" + run);
    print(JSON.stringify(referenceReport(set, run), null, 2));
    return;
  }
  if (command === "questions") {
    const details = questionDetails(root, target === undefined ? undefined : id(target));
    if (target && !details.length) {
      throw Error("Unknown question");
    }
    print(
      format === "json"
        ? JSON.stringify(target ? details[0] : details.map(questionSummary), null, 2)
        : [
            formatQuestions(details, !!target),
            ...(target && details[0].builds ? formatBuildResults(details[0].builds) : []),
          ].join("\n"),
    );
    return;
  }
  if (command === "audit") {
    const filter = o.eval === undefined ? undefined : id(o.eval);
    const runs =
      o.runs === undefined ? listRuns(root) : unique(o.runs.split(",").map(id), (v) => v);
    const summary = audit(loadAuditRuns(root, runs, filter), questionVotes(questionDetails(root)));
    print(format === "md" ? formatAuditMarkdown(summary) : formatAuditJson(summary));
    return;
  }
  if (command === "report") {
    const storage = store(root, id(target));
    const snapshot = reportRun(root, id(target));
    const report = aggregateRun(snapshot, o.panel === undefined ? undefined : id(o.panel));
    const body = format === "md" ? formatMarkdownReport(report) : formatJsonReport(report);
    if (o.promote) {
      recordRules(root);
      storage.promote(format, body + "\n");
    }
    print(body);
    return;
  }
  if (command !== "validate") {
    await afterKill();
  }
  if (command === "check") {
    lifetime = jobLifetime();
    await checkBuilds(id(target), o);
    return;
  }
  const dry = !!o["dry-run"];
  const timeout = positive(
    Number(o.timeout ?? process.env.OFFICE_EVALS_DEFAULT_TIMEOUT ?? 600),
    "timeout",
  );
  const reps = o.reps === undefined ? undefined : positive(Number(o.reps), "reps");
  const caseId = o.case === undefined ? undefined : id(o.case);
  const selected = o.variants?.split(",").map(id);
  const judges = o.judges === undefined ? undefined : unique(o.judges.split(","), (v) => v);
  const direct = judges
    ? parsePanel({
        id: "selected",
        judges: judges.map((model, i) => ({ id: `judge-${i + 1}`, model })),
      })
    : undefined;
  const requested = o.concurrency ?? process.env.OFFICE_EVALS_REVIEW_CONCURRENCY;
  const buildRun =
    command === "run" &&
    (o.resume
      ? store(root, id(o.resume)).spec().cases
      : target
        ? evalCases(root, id(target))
        : []
    ).some(isBuild);
  // Builds are heavy. Run them one at a time unless asked otherwise.
  const concurrency = positive(Number(requested ?? (buildRun ? 1 : reviewLimit())), "concurrency");
  if (buildRun && (o.question || judges)) {
    throw Error("Build runs take --variants; review the finished builds with grade --lenses");
  }
  const inputs =
    command === "run" && !o.resume && !buildRun
      ? questionInputs(
          root,
          unique(o.question?.split(",").map(id) ?? [], (v) => v),
          target ? id(target) : undefined,
        )
      : [];
  // Build questions have their own commands, so an unnamed selection leaves them out.
  const evals = o.question
    ? inputs
    : inputs.filter(
        ({ questions, catalog }) => !questions.some((q) => isBuildQuestion(q, catalog.cases)),
      );
  if (o.question) {
    refuseBuildQuestions(evals);
  }
  const byQuestion = command === "run" && !o.resume && (evals.length > 0 || !target || !!judges);
  if (o.budget !== undefined && !/^\d+(?:\.\d+)?$/.test(o.budget)) {
    throw Error("Expected a positive USD budget");
  }
  const budget =
    o.budget !== undefined
      ? Number(o.budget)
      : byQuestion || process.env.OFFICE_EVALS_INCREMENT_BUDGET !== undefined
        ? Number(process.env.OFFICE_EVALS_INCREMENT_BUDGET ?? 2)
        : null;
  const history = command === "validate" ? [] : library();
  if (command !== "validate") {
    tracker = await trackRoom(root, history);
  }
  estimateTime = wallTime(history);
  const work = planner(
    history,
    command === "validate" ? {} : pricingContext().pricing,
    budget,
    {
      caseId,
      variants: selected,
      capacity: { reviews: concurrency, provider: providerLimit },
      releases: quotaReleases(root),
      privateHolds: privateHolds(root),
      bootstrapUsd: o["bootstrap-usd"] === undefined ? undefined : Number(o["bootstrap-usd"]),
      judges,
      reps,
    },
    tracker?.room,
    !!o.pairwise && (dry || !!o["allow-peak-price"]),
  );
  plannedStops = work.stops;
  const action = {
    kind: command === "grade" ? ("grade" as const) : ("run" as const),
    approved: o.plan,
  };
  if (command === "reference") {
    const evalId = id(target);
    const p = panel(o.panel);
    const set = loadReferences(
      root,
      evalId,
      referenceSplit(o.split),
      dry ? "preview" : "execution",
    );
    const cases = [...set.cases.values()];
    const pass = id(o.pass ?? "baseline");
    const planned = referenceRequests(set, p.value, p.reference);
    const pending = work.requests(evalId, cases, planned);
    if (set.selection !== "dev") {
      plannedStops = new Set(
        [...work.stops].map((reason) =>
          reason.startsWith("budget_stopped:")
            ? "budget_stopped: reference request blocked"
            : reason,
        ),
      );
    }
    const seats = Array.from(
      Map.groupBy(planned, (r) => r.plan.judge.id),
      ([judge, rows]) => {
        const accepted = pending.filter((r) => r.plan.judge.id === judge);
        const charges = accepted.flatMap((r) =>
          r.estimate
            ? [{ kind: "judge" as const, model: r.plan.judge.model, quote: r.estimate }]
            : [],
        );
        const priced = charges.length === accepted.length;
        return {
          judge,
          model: rows[0].plan.judge.model,
          requested: rows.length,
          requests: accepted.length,
          pairs: accepted.filter((r) => "pairPrompt" in r).length,
          estUsd: priced ? charges.reduce((n, r) => n + r.quote.usd, 0) : null,
          reservedUsd: priced
            ? reservation(charges, { reviews: concurrency, provider: providerLimit })
            : null,
        };
      },
    );
    print(
      JSON.stringify(
        {
          pass,
          split: set.selection,
          fingerprint: set.fingerprint,
          draws: 2,
          seats,
          requests: pending.length,
          requested: planned.length,
          estUsd: work.total,
          guard: work.guard,
        },
        null,
        2,
      ),
    );
    const spec = { eval: evalId, cases, questions: [], variants: [], cells: [], timeout, reps: 1 };
    return execute(
      [{ spec, panels: [{ ...p, charges: [] }], prices: new Map(), estUsd: work.total, pending }],
      work,
      {
        kind: "reference",
        approved: o.plan,
        pilot: { pass, folder: set.folder, selection: set.selection, fingerprint: set.fingerprint },
      },
      concurrency,
    );
  }
  if (byQuestion) {
    if (!evals.length) {
      throw Error("No matching questions");
    }
    const plan = questionPlan(evals, work);
    return execute(
      questionBatches(evals, plan, timeout),
      work,
      { ...action, caseOrder: plan.caseOrder },
      concurrency,
    );
  }
  if (command === "grade" && o.listwise) {
    if (!o.question) {
      throw Error("Listwise grading requires --question");
    }
    const draw = Number(o.seed ?? 1);
    if (!Number.isSafeInteger(draw)) {
      throw Error("Expected integer seed");
    }
    const { q, catalog, pending } = rankings(id(o.question), history);
    const batches: Array<Batch> = [];
    const requests = [];
    for (const target of pending) {
      const { rows, panel, reference, plan } = target;
      const first = rows[0];
      if (
        plan.draw !== draw ||
        !work.task(first.task.id) ||
        (judges && !judges.includes(plan.judge.model))
      ) {
        continue;
      }
      const [item] = work.requests(q.selector.eval, catalog.cases, [
        listwiseRequest(target, savedReview),
      ]);
      if (!item) {
        continue;
      }
      batches.push({
        spec: { ...store(root, first.run).spec(), cells: [], questions: [q.id], timeout },
        existing: first.run,
        prices: new Map(),
        pending: [item],
        estUsd: item.usd,
        panels: [{ value: panel, reference, charges: [] }],
      });
      requests.push({
        caseId: first.task.id,
        reviews: rows.map(link),
        models: rows.map((r) => r.model),
        judge: plan.judge,
        draw,
        key: pairKey(plan),
        priorAttempts: target.attempts.length,
        estimate: item.estimate,
      });
    }
    print(
      JSON.stringify(
        {
          method: "listwise",
          question: q.id,
          budget,
          guard: work.guard,
          estUsd: work.total,
          priceBasis: "Ordinary three-review proxy or explicit bootstrap",
          stops: [...work.stops],
          requests,
        },
        null,
        2,
      ),
    );
    return execute(batches, work, action, 1);
  }
  if (command === "grade" && o.lenses) {
    if (!o.question) {
      throw Error("Lens reviews require --question");
    }
    const only = o["only-keys"] === undefined ? undefined : new Set(o["only-keys"].split(","));
    const { q, catalog } = buildQuestion(id(o.question));
    const found = sessionRequests(root, q, catalog, history, {
      only,
      pricing: pricingContext().pricing,
      bootstrapUsd: work.filters.bootstrapUsd,
    });
    const planned = found.requests.filter((r) => work.task(r.c.id));
    const known = new Set(planned.map((r) => r.lens.key));
    const unmatched = [...(only ?? [])].filter((key) => !known.has(key));
    if (unmatched.length) {
      throw new PlanMismatch(`No judge session to request for ${unmatched.join(", ")}`);
    }
    const pending = work.requests(q.selector.eval, catalog.cases, planned);
    // Time is the only thing that ends a session early, so it has its own, longer default.
    const seconds = o.timeout === undefined ? 2700 : timeout;
    print(
      JSON.stringify(
        {
          method: "lenses",
          question: q.id,
          budget,
          guard: work.guard,
          estUsd: work.total,
          stops: [...work.stops],
          timeoutSeconds: seconds,
          requests: pending.map(({ plan, lens, estimate, c }) => ({
            key: lens.key,
            caseId: c.id,
            round: plan.round,
            builds: plan.unblind,
            judge: plan.judge.model,
            lenses: plan.lenses.map((l) => l.id),
            patchBytes: lens.patchBytes,
            priorAttempts: lens.attempts.map(({ status, costUsd }) => ({ status, costUsd })),
            estimate,
          })),
          notRequested: {
            blocked: planned.length - pending.length,
            failedBefore: found.failed,
            refusedSessions: found.refused,
            ineligibleBuilds: found.ineligible,
          },
          unknownAnsweringModel: found.unknownModel,
        },
        null,
        2,
      ),
    );
    const batches = [...Map.groupBy(pending, (r) => keeper(r.plan))].map(([run, items]): Batch => {
      const p = panel(items[0].plan.panel);
      return {
        spec: { ...store(root, run).spec(), cells: [], questions: [q.id], timeout: seconds },
        existing: run,
        prices: new Map(),
        pending: items,
        estUsd: items.some((r) => r.usd === null)
          ? null
          : items.reduce((n, r) => n + (r.usd ?? 0), 0),
        panels: [{ ...p, charges: [] }],
      };
    });
    return execute(batches, work, action, 1);
  }
  if (command === "grade" && o.pairwise) {
    if (!o.question || (!dry && budget === null)) {
      throw Error("Pair grading requires --question and a live --budget");
    }
    const draw = Number(o.seed ?? 1);
    if (!Number.isSafeInteger(draw)) {
      throw Error("Expected integer seed");
    }
    const records = history.flatMap((r) => r.pairs ?? []);
    const seen = new Set<string>();
    const only = o["only-keys"] === undefined ? undefined : new Set(o["only-keys"].split(","));
    const blockedKeys: Array<string> = [];
    const permutations = history.flatMap((r) => [
      ...(r.pairs ?? []),
      ...(r.attempts ?? []).filter((a) => a.status === "invalid" && a.unblind.A && a.unblind.B),
    ]);
    const skip = new Set(o["skip-keys"]?.split(",") ?? []);
    const batches: Array<Batch> = [];
    const requests = [];
    const inputs = questionInputs(
      root,
      unique(o.question.split(",").map(id), (v) => v),
      undefined,
      o.panel === undefined ? undefined : id(o.panel),
    );
    refuseBuildQuestions(inputs);
    for (const { questions, catalog } of inputs) {
      for (const q of questions) {
        if (!q.quality) {
          throw Error("Expected a preference question");
        }
        const groups = matchups(q, select(q, history, catalog), catalog, records);
        for (const { rule, panel: value, reference, pairs } of groups) {
          const members = requiredJudges(value);
          for (const pair of pairs) {
            const { left, right } = pair;
            if (
              !work.task(left.task.id) ||
              (selected && ![left, right].every((r) => selected.includes(r.trial.variantId)))
            ) {
              continue;
            }
            const completed = pairVotes(pair, members, value.id, reference, records);
            const planned = members
              .filter((j) => !judges || judges.includes(j.model))
              .flatMap((judge) => {
                const plan = comparisonPlan(pair, judge, value.id, reference, draw, permutations);
                const key = pairKey(plan);
                if (
                  skip.delete(key) ||
                  seen.has(key) ||
                  completed.some(
                    (v) =>
                      v.draw === draw &&
                      v.judge.model === judge.model &&
                      v.judge.agent === judge.agent,
                  ) ||
                  (only && !only.has(key))
                ) {
                  return [];
                }
                seen.add(key);
                const pairPrompt = comparisonPrompt(pair, plan, reference, savedReview);
                return [{ plan, pairPrompt, c: left.task }];
              });
            const pending = work.requests(q.selector.eval, catalog.cases, planned);
            for (const item of planned) {
              const key = pairKey(item.plan);
              if (only?.delete(key) && !pending.some((p) => p.plan === item.plan)) {
                blockedKeys.push(key);
              }
            }
            if (!pending.length) {
              continue;
            }
            const spec = store(root, left.run).spec();
            const estUsd = pending.some((p) => p.usd === null)
              ? null
              : pending.reduce((n, p) => n + (p.usd ?? 0), 0);
            batches.push({
              spec: { ...spec, cells: [], questions: [q.id], timeout },
              existing: left.run,
              prices: new Map(),
              pending,
              estUsd,
              panels: [{ value, reference, charges: [] }],
            });
            requests.push({
              question: q.id,
              group: rule.id,
              caseId: left.task.id,
              left: link(left),
              right: link(right),
              estUsd,
              judges: pending.map((p) => ({
                model: p.plan.judge.model,
                estimate: p.estimate,
                key: pairKey(p.plan),
              })),
            });
          }
        }
      }
    }
    if (only?.size || skip.size) {
      const message = only?.size
        ? "Unmatched requested pair key"
        : "Unmatched pair request exclusion";
      if (!dry) {
        throw new PlanMismatch(
          "Plan mismatch: " +
            message +
            ". Stop and check a fresh preview against the authorized work.",
        );
      }
      throw Error(message);
    }
    if (blockedKeys.length) {
      requests.length = 0;
      batches.length = 0;
    }
    print(
      JSON.stringify(
        {
          budget,
          guard: blockedKeys.length ? { ...work.guard, reservedUsd: 0 } : work.guard,
          blockedKeys,
          estUsd: blockedKeys.length ? 0 : work.total,
          stops: [...work.stops],
          pairs: requests.length,
          votes: requests.reduce((sum, r) => sum + r.judges.length, 0),
          requests,
        },
        null,
        2,
      ),
    );
    if (blockedKeys.length) {
      diagnostic(
        "Requested pair keys blocked; no requests dispatched: " + blockedKeys.join(", ") + "\n",
      );
    }
    return execute(batches, work, action, 1);
  }
  if (command === "grade") {
    const runId = id(target),
      storage = store(root, runId),
      spec = storage.spec();
    const p =
      o.panel !== undefined
        ? panel(o.panel, o["process-ref"])
        : {
            value: direct,
            reference: o["process-ref"] ? processReference(root, o["process-ref"]) : "",
          };
    if (!p.value) {
      throw Error("Expected --judges or --panel");
    }
    const seed = Number(o.seed ?? 1);
    if (!Number.isSafeInteger(seed)) {
      throw Error("Expected integer seed");
    }
    const cases = evalCases(root, spec.eval);
    if (spec.cases.some(isBuild)) {
      throw Error(
        "Feature builds are reviewed with grade --lenses; ordinary review grading does not apply",
      );
    }
    const pending = work.requests(
      spec.eval,
      cases,
      pendingGrades(
        cases,
        storage,
        p.value,
        p.reference,
        seed,
        selected ? new Set(selected) : undefined,
      ),
    );
    print(
      JSON.stringify(
        pending.map(({ plan, c, bundle, estimate }) => ({
          caseId: c.id,
          judge: plan.judge,
          seed: plan.seed,
          candidates: bundle.candidates.length,
          estimate,
          answerKeyVersion: plan.answerKeyVersion,
        })),
      ),
    );
    return execute(
      [
        {
          spec: { ...spec, cells: [], timeout },
          existing: runId,
          pending,
          prices: new Map(),
          estUsd: work.total,
          panels: [{ value: p.value, reference: p.reference, charges: [] }],
        },
      ],
      work,
      action,
      concurrency,
    );
  }
  const existing = o.resume === undefined ? undefined : id(o.resume);
  const saved = existing ? store(root, existing) : undefined;
  function evalSpec(): RunSpec {
    const evalId = id(target);
    const dir = evalDir(evalId);
    const cases = unique(
      readdirSync(join(dir, "cases"))
        .filter((f) => f.endsWith(".yaml"))
        .sort()
        .map((file) => load(join(dir, "cases", file), parseCase))
        .filter((c) => work.task(c.id))
        .map((c) => pinCase(office, dir, c)),
      (c) => c.id,
    );
    if (!cases.length) {
      throw Error("No matching cases");
    }
    const variants = unique(
      (selected ?? []).map((name) => named("variants", name, parseVariant)),
      (v) => v.id,
    );
    return {
      eval: evalId,
      cases: cases.map(sealCase),
      variants,
      questions: [],
      cells: [],
      timeout,
      reps: reps ?? 1,
    };
  }
  const spec = saved?.spec() ?? evalSpec();
  if (spec.variants.some((v) => v.builder) && !spec.cases.every(isBuild)) {
    throw Error("A builder requires a feature build");
  }
  if (command === "validate") {
    experiment(evalDir(spec.eval));
    for (const v of spec.variants) {
      validateEnvironment(office, v.environment);
      if (spec.cases.some(isBuild)) {
        buildLaunch(office, v);
      }
    }
    for (const c of spec.cases.filter(isBuild)) {
      await validateBuild(evalDir(spec.eval), c);
    }
    if (o.panel !== undefined) {
      panel(o.panel);
    }
    print(
      `Valid: ${spec.cases.length} case${spec.cases.length === 1 ? "" : "s"}, ${spec.variants.length} setup${spec.variants.length === 1 ? "" : "s"}`,
    );
    return;
  }
  if (!spec.variants.length) {
    throw Error("Expected --variants");
  }
  const cells = work.matrix(spec, saved?.trials());
  if (saved) {
    for (const c of spec.cases.filter(isBuild)) {
      if (
        cells.some((v) => v.caseId === c.id) &&
        checksDigest(evalDir(spec.eval), c) !== c.build.checksSha256
      ) {
        throw new PlanMismatch(
          `The checks of ${c.id} changed since this run was approved. Preview a new run instead of resuming this one.`,
        );
      }
    }
  }
  // Someone may have paid for these already, so say so before asking for them again.
  const attempts = history.flatMap((r) =>
    (r.builds ?? []).flatMap(({ build, earlier }) => {
      const trial = r.trials.find((t) => trialKey(t) === build.trialKey);
      const model = r.spec.variants.find((v) => v.id === trial?.variantId)?.model;
      const costUsd = (b: typeof build) => rollup([{ metrics: b.metrics, fraction: 1 }]).usd;
      const open =
        build.end.status === "interrupted" ||
        build.end.reason === "runner_error" ||
        costUsd(build) === null;
      return trial && open
        ? [build, ...earlier].map((b) => ({
            key: build.trialKey,
            caseId: trial.caseId,
            model,
            shown: {
              run: r.runId,
              at: new Date(b.createdAt).toISOString(),
              end: b.end.status,
              costUsd: costUsd(b),
            },
          }))
        : [];
    }),
  );
  print(
    JSON.stringify(
      cells.map((c) => {
        const attemptsBefore = attempts
          .filter((b) => b.caseId === c.caseId && b.model === c.model)
          .map((b) => b.shown);
        return attemptsBefore.length ? { ...c, attemptsBefore } : c;
      }),
      null,
      2,
    ),
  );
  // A finished build isn't built again on resume, so no cell above can show its missing cost.
  for (const { key, shown } of attempts) {
    if (
      shown.run === existing &&
      shown.costUsd === null &&
      !cells.some((c) => trialKey(c) === key)
    ) {
      diagnostic(`Cost unknown: ${shown.run} ${key}\n`);
    }
  }
  if (!cells.length) {
    if (!dry) {
      print("0 pending");
    }
    return execute([], work, action, concurrency);
  }
  return execute(
    [
      {
        spec: {
          ...spec,
          timeout: o.timeout ? timeout : spec.timeout,
          cells: cells.map(({ caseId, variantId, rep }) => ({ caseId, variantId, rep })),
        },
        existing,
        prices: new Map(cells.map((c) => [trialKey(c), c.subject?.reservedUsd ?? null])),
        panels: [],
        estUsd: work.total,
      },
    ],
    work,
    { ...action, priorRuns: existing ? undefined : history.map((r) => r.runId) },
    concurrency,
  );
}
let reserveReason: string | undefined;
try {
  await main();
  if (judgeFailures) {
    diagnostic(`${judgeFailures} judge requests failed; partial results retained.\n`);
    process.exitCode = 1;
  }
} catch (error) {
  diagnostic((error instanceof Error ? error.message : String(error)) + "\n");
  if (ReserveStop.is(error) && Error.isError(error)) {
    reserveReason = error.message;
  }
  process.exitCode =
    Error.isError(error) && error.name === "PlanMismatch"
      ? 6
      : ReserveStop.is(error)
        ? 5
        : BudgetStop.is(error)
          ? 4
          : 1;
} finally {
  for (const [provider, model] of limits.stops) {
    diagnostic(
      `Quota exhausted: provider ${provider}, model ${model}. New requests stopped. Await owner approval before resuming.\n`,
    );
  }
  for (const stop of plannedStops ?? []) {
    diagnostic(stop + "\n");
  }
  const outcome = () =>
    jobOutcome({
      code: Number(process.exitCode ?? 0),
      cancelled: !!lifetime?.signal.aborted,
      live: !!job,
      quota: [...limits.stops.keys()],
      planned: [...(plannedStops ?? [])],
      failures: judgeFailures,
      reserve: reserveReason,
    });
  try {
    await tracker?.finish(!outcome().code, job?.jobId);
  } catch {
    diagnostic("Could not record room snapshot\n");
    process.exitCode ||= 1;
  }
  lifetime?.dispose();
  const result = outcome();
  process.exitCode = result.code;
  job?.end(result.state, result.reason);
}
