import { auditSummary, auditReport, changeDays } from "./audit-record.ts";
import type { AuditRecord, parseRoster } from "./audit-record.ts";
import { filterText } from "./redact.ts";
import { effective } from "./dispatch.ts";
import type { Room } from "./room.ts";
import {
  publicJob,
  publicSession,
  publicRun,
  runQuestions,
  publicQuestion,
  publicText,
} from "./web-evidence.ts";
import { modelGrid } from "./profiles.ts";
import { providerName } from "./model-name.ts";
import { reviewerNames } from "./versions.ts";
import type { Job, jobHistory } from "./jobs.ts";
import { reportPanels } from "./votes.ts";
import { summary } from "./questions.ts";
import { questionVotes, audit } from "./audit.ts";
import { auditDevelopment } from "./audit-development.ts";
import type { DevelopmentBaseline } from "./audit-development.ts";
import type { RunSnapshot } from "./audit.ts";
import { id, InputError, unique } from "./parse.ts";
import { runCosts } from "./costs.ts";
import { scoredRun } from "./report.ts";
import type { Id } from "./types.ts";

export interface EvalApiDeps {
  simulation?: {
    task: string;
    source: string;
    revision: string;
    runtime: string;
    roles: Array<{
      role: string;
      model: string;
      wallMs: number;
      elapsedMs: number;
      guide: string | null;
      usage: { input: number; output: number } | null;
      sessions: Array<{
        child: boolean;
        wallMs: number | null;
        tools: Array<{ name: string; wallMs: number | null }>;
      }>;
    }>;
  };
  evidenceWarning?: () => string;
  roster?: () => ReturnType<typeof parseRoster>;
  audits?: () => Array<AuditRecord>;
  baseline?: () => DevelopmentBaseline | null;
  hostPaths?: Parameters<typeof publicText>[1];
  filterMetadata?: (value: string) => string;
  evals?: (key?: Id) => Array<{ summary: object; detail: object }>;
  machine?: () => object;
  room?: () => Promise<Room>;
  job?: (key: Id) => Job | undefined;
  jobs?: () => ReturnType<typeof jobHistory>;
  questions?: (target?: Id) => Array<Parameters<typeof publicQuestion>[0]>;
  version?: () => string | undefined;
  events?: () => Response;
  listRuns(): ReadonlyArray<Id>;
  loadRun(runId: Id): RunSnapshot;
  review?: (run: Id, trial: RunSnapshot["trials"][number]) => string | null;
  build?: (run: Id, trialKey: string, question?: Id) => object | null;
  loadAllRuns(runIds: ReadonlyArray<Id>, evalId?: Id): ReadonlyArray<RunSnapshot>;
}

export function normalizeBasePath(path = "") {
  const prefix = path.replace(/\/+$/, "");
  if (prefix && !/^(\/[\w-][\w.-]*)+$/.test(prefix)) {
    throw Error("Expected a base path such as /evals");
  }
  return prefix;
}

function response(encode: (body: unknown) => string) {
  return (body: unknown, status = 200) =>
    new Response(encode(body), {
      status,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
}

function error(message: string, status: number) {
  return Response.json({ error: message }, { status, headers: { "Cache-Control": "no-store" } });
}

function panels({ grades, panels }: RunSnapshot) {
  return reportPanels(grades, panels).map((p) => p.id);
}

const cell = (c: { caseId: string; variantId: string }) => JSON.stringify([c.caseId, c.variantId]);

export function runSummary(run: RunSnapshot) {
  const { runId, spec, trials } = run;
  const { usd, billing, partial } = runCosts(trials, run.grades, run).total;
  const names = reviewerNames([run]);
  const timestamp = Number(runId.split("-")[0]);
  return {
    runId,
    eval: spec.eval,
    cost: { usd, billing, partial },
    totalCells: new Set(spec.cells.map(cell)).size,
    coveredCells: new Set(trials.filter((t) => t.outcome.status === "completed").map(cell)).size,
    createdAt: Number.isSafeInteger(timestamp) ? timestamp : null,
    cases: spec.cases.map((c) => c.id),
    models: spec.variants.map((v) => ({ variant: v.id, ...names.identity(v.model) })),
    variants: spec.variants.map((v) => v.id),
    panels: panels(run),
    completedTrials: trials.filter((t) => t.outcome.status === "completed").length,
    totalTrials: spec.cells.length,
  };
}

function filter(params: URLSearchParams, key: string) {
  const values = params.getAll(key);
  if (values.length > 1) {
    throw new InputError(`Repeated ${key}`);
  }
  return values.length ? values[0] : undefined;
}

function linkedQuestions(runId: Id, deps: EvalApiDeps) {
  try {
    return runQuestions(runId, deps.questions?.() ?? []);
  } catch {
    // A broken question must not make its source reviews inaccessible.
    return null;
  }
}

function routes(
  path: string,
  params: URLSearchParams,
  deps: EvalApiDeps,
  json: ReturnType<typeof response>,
) {
  const detail = /^\/api\/jobs\/([^/]+)\/sessions\/([^/]+)$/.exec(path);
  if (detail) {
    const job = deps.job?.(id(detail[1]));
    const session = job && publicSession(job, detail[2]);
    return session ? json(session) : error("Session not found", 404);
  }
  if (path === "/api/machine" && deps.machine) {
    return json(deps.machine());
  }
  if (path === "/api/jobs") {
    const { running, recent } = deps.jobs?.() ?? { running: [], recent: [] };
    const summaryRows = (jobs: typeof running | typeof recent) =>
      jobs.map(publicJob).map((job) => ({
        ...job,
        backoffs: job.backoffs.map((b) => ({
          ...b,
          providerDisplayName: b.provider ? providerName(b.provider) : null,
        })),
        limits: job.limits
          ? effective(job.limits, job.backoffs, {
              review: job.cells.running,
              judge: job.votes.running,
            })
          : null,
      }));
    return json({
      simulated: deps.simulation ? true : undefined,
      running: summaryRows(running),
      recent: summaryRows(recent),
    });
  }
  if (path === "/api/questions") {
    return json((deps.questions?.() ?? []).map(summary));
  }
  if (path.startsWith("/api/questions/")) {
    const key = id(decodeURIComponent(path.slice("/api/questions/".length)));
    const detail = deps.questions?.(key)[0];
    return detail ? json(publicQuestion(detail)) : error("Question not found", 404);
  }
  if (path === "/api/version") {
    const buildId = deps.version?.();
    return buildId ? json({ buildId }) : error("Build unavailable", 404);
  }
  if (path === "/api/events" && deps.events) {
    return deps.events();
  }
  if (path === "/api/health") {
    return json({ ok: true, runsCount: deps.listRuns().length });
  }
  if (path === "/api/evals") {
    return json((deps.evals?.() ?? []).map((e) => e.summary));
  }
  if (path.startsWith("/api/evals/")) {
    const key = id(decodeURIComponent(path.slice("/api/evals/".length)));
    const entry = deps.evals?.(key)[0];
    return entry ? json(entry.detail) : error("Experiment not found", 404);
  }
  if (path === "/api/runs") {
    const runs = deps.listRuns().flatMap((runId) => {
      try {
        return [runSummary(deps.loadRun(runId))];
      } catch {
        return [];
      }
    });
    return json(
      runs.sort(
        (a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0) || b.runId.localeCompare(a.runId),
      ),
    );
  }
  const built = /^\/api\/runs\/([^/]+)\/builds\/([^/]+)$/.exec(path);
  if (built) {
    const runId = id(decodeURIComponent(built[1]));
    const question = filter(params, "question");
    const found = deps.listRuns().includes(runId)
      ? deps.build?.(
          runId,
          decodeURIComponent(built[2]),
          question === undefined ? undefined : id(question),
        )
      : null;
    return found ? json(found) : error("Build not found", 404);
  }
  if (path.startsWith("/api/runs/")) {
    const match = /^\/api\/runs\/([^/]+)(?:\/trials\/([^/]+))?$/.exec(path);
    if (!match) {
      return error("Run not found", 404);
    }
    const runId = id(decodeURIComponent(match[1]));
    const panel = filter(params, "panel");
    const selectedPanel = panel === undefined ? undefined : id(panel);
    const evidence = publicRun(runId, deps);
    if (!evidence) {
      return error("Run not found", 404);
    }
    const { run } = evidence;
    if (match[2]) {
      const review = evidence.review(decodeURIComponent(match[2]));
      return review ? json(review) : error("Review unavailable", 404);
    }
    const availablePanels = panels(run);
    if (selectedPanel && !availablePanels.includes(selectedPanel)) {
      return error("Panel not found", 404);
    }
    const { report, counted } = scoredRun(run, selectedPanel);
    const names = reviewerNames([run]);
    return json({
      runId,
      eval: run.spec.eval,
      summary: runSummary(run),
      questions: linkedQuestions(runId, deps),
      simulation: deps.simulation,
      builds: run.spec.cases.some((c) => c.build) || undefined,
      availablePanels,
      selectedPanel: selectedPanel ?? null,
      trials: evidence.trials(report.grades, counted),
      cases: report.cases,
      quotaExhausted: report.quotaExhausted,
      quotaExhaustedGrades: report.quotaExhaustedGrades,
      quotaExhaustedVotes: report.quotaExhaustedVotes,
      panels: report.panels,
      costs: report.costs,
      variants: report.variants.map((v) => {
        const variant = run.spec.variants.find((x) => x.id === v.variant);
        return variant ? { ...v, ...names.identity(variant.model) } : v;
      }),
    });
  }
  if (path === "/api/audits") {
    let roster: ReturnType<typeof parseRoster> = [];
    let rosterError: string | undefined;
    try {
      roster = deps.roster?.() ?? [];
    } catch (error_) {
      rosterError =
        error_ instanceof Error && error_.message.includes("Challenger must be independent")
          ? "Invalid audit roster: the challenger must be independent of the auditors."
          : "Cannot read the audit roster. Check audits/roster.yaml syntax and fields.";
    }
    return json({
      warning: deps.evidenceWarning?.() ?? "",
      roster,
      rosterError,
      audits: (deps.audits?.() ?? []).map(auditSummary),
    });
  }
  if (path.startsWith("/api/audits/")) {
    const key = id(decodeURIComponent(path.slice("/api/audits/".length)));
    const a = deps.audits?.().find((r) => r.id === key);
    return a ? json(auditReport(a)) : error("Audit not found", 404);
  }
  if (path === "/api/changes") {
    return json(changeDays(deps.audits?.() ?? []));
  }
  if (path === "/api/judge-baseline") {
    return json(deps.baseline?.() ?? null);
  }
  if (path === "/api/audit") {
    const evalId = filter(params, "eval");
    const runs = filter(params, "runs");
    const known = deps.listRuns();
    const selected = runs === undefined ? known : unique(runs.split(",").map(id), (value) => value);
    if (runs !== undefined && selected.some((runId) => !known.includes(runId))) {
      return error("Run not found", 404);
    }
    const report = audit(
      deps.loadAllRuns(selected, evalId === undefined ? undefined : id(evalId)),
      questionVotes(deps.questions?.() ?? []),
    );
    const development = auditDevelopment(deps.baseline, evalId, runs);
    return json({
      ...report,
      judges: report.judges.map((judge) => ({ ...judge, development: development(judge.model) })),
    });
  }
  if (path === "/api/models" || path.startsWith("/api/models/")) {
    const role = filter(params, "role"),
      evalId = filter(params, "eval");
    if (role !== undefined && role !== "reviewer" && role !== "judge") {
      throw new InputError("Invalid role");
    }
    const grid = modelGrid(
      deps.questions?.() ?? [],
      role,
      evalId === undefined ? undefined : id(evalId),
    );
    if (path !== "/api/models") {
      if (!role) {
        throw new InputError("Missing role");
      }
      const model = decodeURIComponent(path.slice("/api/models/".length));
      const rows = grid.rows.filter((row) => row.cells.some((c) => c.model === model));
      const cell = rows[0]?.cells.find((c) => c.model === model);
      return cell
        ? json({
            cell,
            peer: rows[0].cells.find((c) => c.model !== model)?.arm ?? null,
            evidence: cell.evidence,
            rows,
          })
        : error("Model not found", 404);
    }
    return json(grid);
  }
  return error("Not found", 404);
}

const loopback = new Set(["localhost", "127.0.0.1", "[::1]"]);
export function createEvalApi(deps: EvalApiDeps, basePath = "", serveHost?: string) {
  if (serveHost !== undefined && !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/i.test(serveHost)) {
    throw Error("Expected a Serve hostname without port");
  }
  const prefix = normalizeBasePath(basePath);
  const filterMetadata = publicText(deps.filterMetadata ?? filterText, deps.hostPaths);
  const json = response((body) =>
    JSON.stringify(body, (_, value: unknown) =>
      typeof value === "string" ? filterMetadata(value) : value,
    ),
  );
  return (request: Request, serveAsset?: (path: string) => Response | Promise<Response>) => {
    const url = new URL(request.url);
    const authority = request.headers.get("host") ?? url.host;
    const name = /^(\[::1\]|[a-z0-9.-]+)(?::\d{1,5})?$/i.exec(authority)?.[1].toLowerCase();
    if (
      !name ||
      !(loopback.has(name) || (request.method === "GET" && name === serveHost?.toLowerCase()))
    ) {
      return error("Unrecognized host", 403);
    }
    const { pathname, searchParams } = url;
    if (prefix && pathname !== prefix && !pathname.startsWith(`${prefix}/`)) {
      return error("Not found", 404);
    }
    const path = pathname.slice(prefix.length);
    if (path !== "/api" && !path.startsWith("/api/")) {
      return serveAsset?.(path) ?? error("Not found", 404);
    }
    if (request.method !== "GET") {
      return error("Method not allowed", 405);
    }
    if (path === "/api/room" && deps.room) {
      return deps
        .room()
        .then((r) => json(r))
        .catch(() => error("Room unavailable", 500));
    }
    try {
      return routes(path, searchParams, deps, json);
    } catch (error_) {
      if (error_ instanceof InputError || error_ instanceof URIError) {
        return error("Invalid request", 400);
      }
      return error("Unable to read evaluation data", 500);
    }
  };
}
