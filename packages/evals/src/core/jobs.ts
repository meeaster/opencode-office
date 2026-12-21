import type { Backoff, Limits } from "./dispatch.ts";
import type { Footprint, Peaks } from "../adapters/machine.ts";
import type { RangeS } from "./timing.ts";
import type { Snapshot } from "../adapters/session-db.ts";
import type { SessionTreeMetrics, Id } from "./types.ts";

export type WorkEnd = "completed" | "failed" | "quota_stopped";
export type JobEnd =
  | "completed"
  | "cancelled"
  | "budget_stopped"
  | "reserve_stopped"
  | "quota_stopped"
  | "failed";
type Status =
  | { state: "running"; reason: string; endedAt: null }
  | { state: JobEnd; reason: string; endedAt: number }
  | { state: "failed"; reason: "worker_lost"; endedAt: null };
export function status(state: "running" | JobEnd, reason: string, endedAt: number | null): Status {
  if (state === "running" && endedAt === null) {
    return { state, reason, endedAt };
  }
  if (state !== "running" && endedAt !== null) {
    return { state, reason, endedAt };
  }
  throw Error("Invalid stored job lifecycle");
}
type Identity = { model: string; displayName: string; duration: RangeS | null; basis: string };
type CellWork = Identity & { case: Id; variant: Id; startedAt: number };
type VoteWork = Identity & { case: Id; judge: Id; startedAt: number };
type Progress<T> = { planned: number; done: number; running: Array<T> };
export type JobSession = Omit<Snapshot["sessions"][number], "tools"> & {
  footprint: Footprint | null;
  serverId: string | null;
  firstTokenAt: number | null;
  tools: Snapshot["sessions"][number]["tools"] | null;
  case: Id;
  role: string;
  observedAt: number;
};
export type Job = Status & {
  limits: Limits | null;
  machinePeaks: Peaks | null;
  backoffs: Array<Backoff>;
  sessions: Array<JobSession>;
  elapsedS: number;
  finish: RangeS | null;
  overrun: boolean;
  basis: Array<string>;
  jobId: string;
  planId: string | null;
  kind: "run" | "grade" | "reference";
  pid: number;
  startedAt: number;
  heartbeatAt: number;

  questions: Array<Id>;
  eval: Id | null;
  runIds: Array<Id>;
  panel: Id | null;
  budgetUsd: number | null;
  spentUsd: number;
  estimatedUsd: number | null;
  phase: "reviewing" | "grading";
  cells: Progress<CellWork>;
  votes: Progress<VoteWork>;
  lastEvent: string;
};
export function newJob(kind: Job["kind"], jobId: string, pid: number, now: number): Job {
  return {
    kind,
    limits: null,
    reason: "planning",
    machinePeaks: null,
    backoffs: [],
    sessions: [],
    elapsedS: 0,
    finish: null,
    overrun: false,
    basis: [],
    jobId,
    planId: null,
    pid,
    startedAt: now,
    heartbeatAt: now,
    endedAt: null,
    state: "running",
    questions: [],
    eval: null,
    runIds: [],
    panel: null,
    budgetUsd: null,
    spentUsd: 0,
    estimatedUsd: null,
    phase: kind === "run" ? "reviewing" : "grading",
    cells: { planned: 0, done: 0, running: [] },
    votes: { planned: 0, done: 0, running: [] },
    lastEvent: "Planning",
  };
}
export type JobPlan = Partial<
  Pick<Job, "planId" | "eval" | "questions" | "panel" | "budgetUsd" | "estimatedUsd">
> & { runId?: Id; cells?: number; votes?: number };
export type Work = CellWork | VoteWork;
type Change =
  | { plan: JobPlan }
  | { work: Work; state: "running"; reason: "dispatch" }
  | { work: Work; state: WorkEnd; reason: string; metrics?: SessionTreeMetrics }
  | { end: JobEnd; reason?: string };
export function progress(job: Job, now: number, change?: Change): Job {
  const elapsedS = Math.max(0, (now - job.startedAt) / 1000);
  const next = {
    ...job,
    heartbeatAt: now,
    elapsedS,
    overrun: job.overrun || (!!job.finish && elapsedS > job.finish.p90S),
  };
  if (!change) {
    return next;
  }
  if ("plan" in change) {
    const { runId, cells, votes, ...info } = change.plan;
    return {
      ...next,
      ...info,
      runIds: runId ? [...new Set([...job.runIds, runId])] : job.runIds,
      cells: { ...job.cells, planned: cells ?? job.cells.planned },
      votes: { ...job.votes, planned: votes ?? job.votes.planned },
    };
  }
  if ("end" in change) {
    return {
      ...next,
      state: change.end,
      reason: change.reason ?? change.end,
      endedAt: now,
      cells: { ...job.cells, running: [] },
      votes: { ...job.votes, running: [] },
      lastEvent:
        change.end === "completed" && job.lastEvent !== "Planning"
          ? job.lastEvent
          : `${change.end}: ${change.reason ?? job.lastEvent}`,
    };
  }
  const { work } = change;
  const result = change.state === "running" ? undefined : change.state;
  const metrics = change.state === "running" ? undefined : change.metrics;
  function update<T extends Work>(p: Progress<T>, item: T) {
    // Concurrent repetitions can have identical IDs and timestamps. Match the original work object.
    return {
      ...p,
      done: p.done + Number(result === "completed"),
      running: result ? p.running.filter((w) => w !== item) : [...p.running, item],
    };
  }
  if ("variant" in work) {
    next.phase = "reviewing";
    next.panel = null;
    next.cells = update(job.cells, work);
  } else {
    next.phase = "grading";
    next.votes = update(job.votes, work);
  }
  if (metrics) {
    next.spentUsd += metrics.estimatedCost + metrics.reportedCost;
  }
  if (next.state === "running") {
    next.reason = change.reason;
  }
  next.lastEvent = `${work.displayName} ${result ?? "started"} ${work.case}`;
  return next;
}
export const staleAfterMs = 60_000;
export function jobHistory(jobs: ReadonlyArray<Job>, now: number, alive: (pid: number) => boolean) {
  const running: Array<Job> = [],
    recent: Array<Job> = [];
  for (const stored of jobs) {
    const elapsedS = Math.max(0, ((stored.endedAt ?? now) - stored.startedAt) / 1000);
    const job = {
      ...stored,
      elapsedS,
      overrun: stored.overrun || (!!stored.finish && elapsedS > stored.finish.p90S),
    };
    if (job.state !== "running") {
      recent.push(job);
    } else if (now - job.heartbeatAt > staleAfterMs && !alive(job.pid)) {
      recent.push({
        ...job,
        state: "failed",
        reason: "worker_lost",
        endedAt: null,
        cells: { ...job.cells, running: [] },
        votes: { ...job.votes, running: [] },
      });
    } else {
      running.push(job);
    }
  }
  running.sort((a, b) => b.startedAt - a.startedAt);
  recent.sort((a, b) => (b.endedAt ?? b.heartbeatAt) - (a.endedAt ?? a.heartbeatAt));
  return {
    running,
    recent: recent
      .slice(0, 10)
      .map((job) => ({
        ...job,
        elapsedS: job.endedAt === null || job.endedAt < job.startedAt ? null : job.elapsedS,
      })),
  };
}

type Outcome = { code: number; state: JobEnd; reason?: string };
export function jobOutcome(input: {
  cancelled: boolean;
  code: number;
  failures: number;
  quota: Array<string>;
  planned: Array<string>;
  live: boolean;
  reserve?: string;
}): Outcome {
  const { cancelled, code, failures, quota, planned, live, reserve } = input;
  if (cancelled) {
    return { code: 130, state: "cancelled", reason: "signal" };
  }
  if (code === 6) {
    return { code, state: "failed", reason: "plan_mismatch" };
  }
  const hold = planned.find((s) => s.startsWith("quota_exhausted:"));
  if (quota.length || hold || code === 3) {
    return {
      code: 3,
      state: "quota_stopped",
      reason: quota.length ? "quota: " + quota.join(", ") : hold,
    };
  }
  const protection =
    reserve ??
    (live
      ? planned.find((s) => s.startsWith("reserve_stopped:"))?.slice("reserve_stopped: ".length)
      : undefined);
  if (protection || code === 5) {
    return { code: 5, state: "reserve_stopped", reason: protection };
  }
  const budget = live && planned.some((s) => s.startsWith("budget_stopped"));
  if (code === 4 || budget) {
    return { code: 4, state: "budget_stopped" };
  }
  if (code || failures || planned.some((s) => s.startsWith("Missing required judge"))) {
    return {
      code: code || 1,
      state: "failed",
      reason: failures ? "partial_judge_failure" : undefined,
    };
  }
  return { code: 0, state: "completed" };
}
