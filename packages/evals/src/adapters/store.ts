import { caseRevision, reviewDigest, sha256 } from "../core/identity.ts";
import { parseListwise } from "../core/listwise.ts";
import { parseBuildChecks, parseBuildRecord } from "../core/builds.ts";
import type { BuildChecks, BuildRecord, SavedBuild } from "../core/builds.ts";
import { evidence, safeOutput } from "./redaction.ts";
import { forecast } from "../core/timing.ts";
import type { TimedItem } from "../core/timing.ts";
import { toolEntry } from "./session-db.ts";
import type { Snapshot } from "./session-db.ts";
import type { Answers, GradePlan } from "../core/types.ts";
import { pairKey, parsePair } from "../core/pairs.ts";
import type { PairRecord } from "../core/pairs.ts";
import { modelIdentity } from "../core/model-name.ts";
import { parseModelHistory, versionAt, versionOf } from "../core/versions.ts";
import type { Backoff, Limits } from "../core/dispatch.ts";
import { sampler, peaks } from "./machine.ts";
import { status, staleAfterMs, jobHistory, newJob, progress } from "../core/jobs.ts";
import type { Job, JobEnd, JobPlan, WorkEnd } from "../core/jobs.ts";
import { gradeKey } from "../core/blind.ts";
import {
  fingerprint,
  quotaTime,
  positive,
  yaml,
  unique,
  text,
  list,
  object,
  parseMetrics,
  parsePanel,
  id,
  parseSpec,
  parseTrial,
  parseChecks,
  parseGradePlan,
  parseGrade,
} from "../core/parse.ts";
import {
  realpathSync,
  statSync,
  watch,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { join, dirname, relative, sep } from "node:path";
import { trialKey } from "../core/matrix.ts";
import type {
  Json,
  Id,
  RunSpec,
  Trial,
  Check,
  GradeRecord,
  SessionTreeMetrics,
} from "../core/types.ts";
export function files(folder: string, ext: string) {
  return existsSync(folder)
    ? readdirSync(folder, { withFileTypes: true })
        .flatMap((e) => (e.isFile() && e.name.endsWith(ext) ? [e.name] : []))
        .sort()
    : [];
}
export function definitions<T extends { id: Id }>(folder: string, parse: (value: unknown) => T) {
  return unique(
    files(folder, ".yaml").map((f) => yaml(readFileSync(join(folder, f), "utf8"), parse)),
    (v) => v.id,
  );
}
export function atomic(path: string, data: string | Uint8Array) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${crypto.randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, data, { mode: 0o600, flag: "wx" });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}
function specPath(root: string, run: string) {
  return join(root, "runs", run, "run.json");
}
export function listRuns(root: string): Array<Id> {
  const dir = join(root, "runs");
  if (!existsSync(dir)) {
    return [];
  }
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(specPath(root, entry.name)))
    .map((entry) => id(entry.name))
    .sort();
}
// Only operational holds cross the private result boundary.
export function privateHolds(root: string) {
  const dir = join(root, "references", ".quota");
  return files(dir, ".json").map((file) => {
    const row = object(JSON.parse(readFileSync(join(dir, file), "utf8")));
    return {
      provider: text(row.provider, "provider"),
      createdAt: quotaTime(row.createdAt),
      resetsAt: row.resetsAt === undefined ? undefined : quotaTime(row.resetsAt),
    };
  });
}
export function store(root: string, run: Id, sharedRoot?: string) {
  function hold(record: GradeRecord | PairRecord) {
    if (sharedRoot && record.status === "quota_exhausted") {
      atomic(
        join(sharedRoot, "references", ".quota", crypto.randomUUID() + ".json"),
        JSON.stringify({
          provider: record.provider,
          createdAt: record.createdAt ?? Date.now(),
          resetsAt: record.resetsAt,
        }),
      );
    }
  }
  const dir = join(root, "runs", run);
  const spec = specPath(root, run);
  function save(path: string, data: unknown) {
    atomic(join(dir, path + ".json"), JSON.stringify(data, null, 2));
  }
  function records<T>(name: string, parse: (v: unknown) => T): Array<T> {
    const folder = join(dir, name);
    return existsSync(folder)
      ? readdirSync(folder)
          .filter((f) => f.endsWith(".json"))
          .sort()
          .map((f) => {
            const path = join(folder, f);
            return parse(JSON.parse(readFileSync(path, "utf8")));
          })
      : [];
  }
  const read = (path: string) => readFileSync(join(dir, path), "utf8");
  function saveSpec(value: RunSpec) {
    const clean = parseSpec(value);
    save("run", { ...clean, caseRevisions: clean.cases.map(caseRevision) });
  }
  return {
    create(value: RunSpec) {
      mkdirSync(dirname(dir), { recursive: true, mode: 0o700 });
      mkdirSync(dir, { mode: 0o700 });
      saveSpec(value);
    },
    spec(): RunSpec {
      const { caseRevisions, ...data } = object(JSON.parse(readFileSync(spec, "utf8")));
      const parsed = parseSpec(data);
      if (JSON.stringify(caseRevisions) !== JSON.stringify(parsed.cases.map(caseRevision))) {
        throw Error("Case revision mismatch");
      }
      return parsed;
    },
    releaseUnstartedCells() {
      const snapshot = this.spec();
      const started = new Set(this.trials().map(trialKey));
      saveSpec({ ...snapshot, cells: snapshot.cells.filter((c) => started.has(trialKey(c))) });
    },
    saveTrial(t: Trial, checks: Array<Check>) {
      const key = trialKey(t);
      const previous = join(dir, "trials", key + ".json");
      if (existsSync(previous)) {
        const prior = parseTrial(JSON.parse(readFileSync(previous, "utf8")));
        // Only these are ever tried again.
        if (
          prior.outcome.status === "failed" &&
          (prior.outcome.reason === "interrupted" || prior.outcome.reason === "runner_error")
        ) {
          save(`review-attempts/${key}-${prior.createdAt}`, prior);
        }
      }
      save(`checks/${key}`, checks);
      // The trial is the commit marker, so an interrupted check is retried.
      save(`trials/${key}`, {
        ...t,
        createdAt: t.createdAt === undefined ? Date.now() : t.createdAt,
      });
    },
    trials: () =>
      records("trials", parseTrial).map((t): Trial => {
        const o = t.outcome;
        if (o.status !== "completed") {
          return t;
        }
        try {
          return {
            ...t,
            reviewDigest: reviewDigest({
              output: read(o.outputPath),
              diff: o.diffPath ? read(o.diffPath) : undefined,
            }),
          };
        } catch (error) {
          if (error instanceof Error && "code" in error && error.code === "ENOENT") {
            return t;
          }
          throw error;
        }
      }),
    checks: () => records("checks", parseChecks).flat(),
    reviewAttempts: () => records("review-attempts", parseTrial),
    attempts: () =>
      records("attempts", (value) => {
        const row = object(value);
        if (
          row.status !== "interrupted" &&
          row.status !== "invalid" &&
          row.status !== "failed" &&
          row.status !== "timed_out"
        ) {
          throw Error("Invalid judge attempt");
        }
        return {
          ...parseGradePlan(row),
          status: row.status,
          wallMs: typeof row.wallMs === "number" ? row.wallMs : null,
          metrics: row.metrics === null ? null : parseMetrics(row.metrics),
        };
      }),
    saveAttempt(
      plan: GradePlan,
      status: string,
      wallMs: number,
      metrics: SessionTreeMetrics,
      sessionId?: string,
      diagnostic?: { rawResponse: string; validationError: string },
    ) {
      atomic(
        join(dir, "attempts", crypto.randomUUID() + ".json"),
        JSON.stringify({
          ...plan,
          status,
          wallMs,
          metrics,
          sessionId,
          ...diagnostic,
          createdAt: Date.now(),
        }),
      );
    },
    saveGrade(g: GradeRecord) {
      hold(g);
      // A late sibling must never overwrite a hold or superseded evidence.
      const key = new Bun.CryptoHasher("sha256").update(gradeKey(g)).digest("hex");
      save("grades/" + key + "-" + crypto.randomUUID(), {
        ...g,
        createdAt: g.createdAt === undefined ? Date.now() : g.createdAt,
      });
    },
    listwise(cases?: RunSpec["cases"]) {
      return files(join(dir, "listwise"), ".json").map((file) => {
        try {
          const data = read(join("listwise", file));
          const record = parseListwise(JSON.parse(data), cases ?? this.spec().cases);
          if (file === pairKey(record) + "-" + sha256(data) + ".json") {
            return record;
          }
        } catch {
          // A broken supporting assessment must not hide the question's existing decision.
        }
        return { status: "corrupt" as const, key: file.split("-")[0] };
      });
    },
    saveListwise(
      record: GradePlan & {
        method: string;
        prompt: string;
        status: string;
        wallMs: number;
        metrics: SessionTreeMetrics;
        sessionId?: string;
        result?: unknown;
        rawResponse?: string;
        validationError?: string;
        message?: string;
      },
    ) {
      const data = JSON.stringify(
        {
          ...record,
          prompt: evidence(record.prompt),
          createdAt: Date.now(),
          requestId: crypto.randomUUID(),
        },
        null,
        2,
      );
      parseListwise(JSON.parse(data), this.spec().cases);
      atomic(join(dir, "listwise", pairKey(record) + "-" + sha256(data) + ".json"), data);
    },
    pairs: () => records("pairs", parsePair),
    savePair(record: PairRecord) {
      hold(record);
      const key = pairKey(record);
      save("pairs/" + key + "-" + crypto.randomUUID(), parsePair(record));
    },
    grades: () => records("grades", parseGrade),
    artifact(key: string, kind: "output" | "diff", body: string) {
      const path = join("artifacts", key + "." + kind);
      atomic(join(dir, path), evidence(body));
      return path;
    },
    // Builds keep one artifact per attempt. A patch is stored exactly, or it would not apply.
    buildArtifact(key: string, attempt: number, kind: string, body: string | Uint8Array) {
      const path = join("artifacts", `${key}--${attempt}.${kind}`);
      atomic(join(dir, path), body);
      return path;
    },
    saveBuild(b: BuildRecord) {
      save(`builds/${b.trialKey}--${b.createdAt}`, parseBuildRecord(b));
    },
    saveBuildChecks(c: BuildChecks) {
      save(`build-checks/${c.trialKey}--${c.createdAt}`, parseBuildChecks(c));
    },
    /** The newest attempt of each trial with the newest checks of that attempt. */
    builds(): Array<SavedBuild> {
      const checks = records("build-checks", parseBuildChecks);
      const newest = <T extends { createdAt: number }>(rows: Array<T>) =>
        rows.toSorted((a, b) => b.createdAt - a.createdAt);
      return [...Map.groupBy(records("builds", parseBuildRecord), (b) => b.trialKey).values()].map(
        (attempts) => {
          const [build, ...earlier] = newest(attempts);
          const own = checks.filter(
            (c) => c.trialKey === build.trialKey && c.buildCreatedAt === build.createdAt,
          );
          return { build, checks: newest(own).at(0) ?? null, earlier };
        },
      );
    },
    path: (relative: string) => join(dir, relative),
    promote(format: "md" | "json", body: string) {
      atomic(join(root, "reports", `${run}.${format}`), safeOutput(body));
    },
  };
}
export type Store = ReturnType<typeof store>;

function modelHistory(root: string) {
  const path = join(root, "model-history.yaml");
  return existsSync(path) ? yaml(readFileSync(path, "utf8"), parseModelHistory) : [];
}
export function loadRuns(root: string, runIds: ReadonlyArray<Id>, evalId?: Id) {
  const panels = definitions(join(root, "panels"), parsePanel);
  const history = modelHistory(root);
  return runIds.flatMap((runId) => {
    const storage = store(root, runId);
    const spec = storage.spec();
    if (evalId && spec.eval !== evalId) {
      return [];
    }
    // Records without a date are older than dating itself, so their run's start stands in.
    const started = Number(runId.split("-")[0]);
    function versioned<T extends Answers & { createdAt?: number | null }>(
      record: T,
      model?: string,
    ) {
      const version =
        versionOf(record) ?? (model && versionAt(history, model, record.createdAt ?? started));
      return version ? { ...record, version } : record;
    }
    // Builds record their own answering model.
    const models = new Map(
      spec.cases.some((c) => c.build) ? [] : spec.variants.map((v) => [v.id, v.model]),
    );
    const vote = <T extends GradePlan & { createdAt?: number | null }>(g: T) =>
      versioned(g, g.judge.model);
    return [
      {
        runId,
        panels,
        spec,
        trials: storage.trials().map((t) => versioned(t, models.get(t.variantId))),
        checks: storage.checks(),
        attempts: storage.attempts(),
        reviewAttempts: storage.reviewAttempts(),
        grades: storage.grades().map(vote),
        pairs: storage.pairs().map(vote),
        listwise: storage.listwise(spec.cases),
      },
    ];
  });
}

export function readReview(root: string, run: Id, t: Trial) {
  const file = "artifacts/" + trialKey(t) + ".output";
  if (t.outcome.status !== "completed" || t.outcome.outputPath !== file) {
    return null;
  }
  const path = join(realpathSync(root), "runs", run, file);
  try {
    return realpathSync(path) === path && statSync(path).isFile()
      ? readFileSync(path, "utf8")
      : null;
  } catch {
    return null;
  }
}
export function loadAuditRuns(root: string, ids: ReadonlyArray<Id>, evalId?: Id) {
  return loadRuns(root, ids, evalId).map((run) => {
    const characters = new Map<string, number>();
    for (const t of run.trials) {
      const text = readReview(root, run.runId, t);
      if (text !== null) {
        characters.set(trialKey(t), Array.from(text).length);
      }
    }
    return { ...run, characters };
  });
}
function jobDir(root: string) {
  return join(root, "runs", ".jobs");
}
function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(error instanceof Error && "code" in error && error.code === "ESRCH");
  }
}
function nonnegative(value: unknown) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw Error("Invalid job number");
  }
  return value;
}
function nullable(value: unknown) {
  return value === null ? null : nonnegative(value);
}
function parseProgress<T>(value: unknown, read: (item: Record<string, Json>) => T) {
  const data = object(value);
  return {
    planned: nonnegative(data.planned),
    done: nonnegative(data.done),
    running: list(data.running, (v) => read(object(v))),
  };
}
function workIdentity(v: Record<string, Json>) {
  return {
    ...modelIdentity(text(v.model, "model")),
    duration: range(v.duration),
    basis: text(v.basis, "basis"),
  };
}
const str = (v: unknown) => (v === null ? null : text(v, "session field"));
function parseSession(value: unknown): Job["sessions"][number] {
  const s = object(value),
    c = object(s.context),
    a = object(s.subagents);
  return {
    serverId: str(s.serverId),
    firstTokenAt: nullable(s.firstTokenAt),
    footprint:
      s.footprint !== null
        ? {
            peakRssBytes: nonnegative(object(s.footprint).peakRssBytes),
            diskBytes: nonnegative(object(s.footprint).diskBytes),
            cpuSeconds: nonnegative(object(s.footprint).cpuSeconds),
          }
        : null,
    startedAt: nullable(s.startedAt),
    endedAt: nullable(s.endedAt),
    sessionId: text(s.sessionId, "session"),
    parentId: str(s.parentId),
    rootId: text(s.rootId, "root"),
    case: id(s.case),
    role: text(s.role, "role"),
    model: str(s.model),
    observedAt: nonnegative(s.observedAt),
    steps: nonnegative(s.steps),
    status: str(s.status),
    statusReason: str(s.statusReason),
    modelReason: str(s.modelReason),
    currentTool: str(s.currentTool),
    tools: s.tools === null ? null : list(s.tools, toolEntry),
    toolReason: str(s.toolReason),
    metrics: parseMetrics(s.metrics),
    children: list(s.children, (v) => text(v, "child")),
    subagents: { total: nonnegative(a.total), running: nullable(a.running) },
    context: {
      model: str(c.model),
      used: nullable(c.used),
      limit: nullable(c.limit),
      percent: nullable(c.percent),
      reason: str(c.reason),
    },
  };
}
export function loadJob(root: string, key: Id) {
  const path = join(jobDir(root), key + ".json");
  return existsSync(path) ? parseJob(JSON.parse(readFileSync(path, "utf8"))) : undefined;
}
function range(value: unknown) {
  if (value === null) {
    return null;
  }
  const r = object(value);
  return { p10S: nonnegative(r.p10S), p50S: nonnegative(r.p50S), p90S: nonnegative(r.p90S) };
}
function parseLimits(value: unknown) {
  const s = object(value),
    k = object(s.byKind);
  return {
    byKind: {
      judge: Array.isArray(k.judge)
        ? list(k.judge, (p) => text(p, "judge provider"))
        : positive(k.judge, "judge"),
      review: positive(k.review, "review"),
    },
    byProvider: Object.fromEntries(
      Object.entries(object(s.byProvider)).map(([name, n]) => [name, positive(n, "provider")]),
    ),
  };
}
function parseJob(value: unknown): Job {
  const j = object(value);
  const { kind, phase, state } = j;
  if (
    (kind !== "run" && kind !== "grade" && kind !== "reference") ||
    (phase !== "reviewing" && phase !== "grading") ||
    (state !== "running" &&
      state !== "completed" &&
      state !== "quota_stopped" &&
      state !== "budget_stopped" &&
      state !== "reserve_stopped" &&
      state !== "cancelled" &&
      state !== "failed") ||
    typeof j.pid !== "number" ||
    !Number.isSafeInteger(j.pid) ||
    j.pid <= 0
  ) {
    throw Error("Invalid job");
  }
  return {
    machinePeaks:
      j.machinePeaks !== null
        ? {
            samples: nonnegative(object(j.machinePeaks).samples),
            load1: nonnegative(object(j.machinePeaks).load1),
            minAvailableMemoryBytes: nonnegative(object(j.machinePeaks).minAvailableMemoryBytes),
            minTempFreeBytes: nonnegative(object(j.machinePeaks).minTempFreeBytes),
            minWorktreeFreeBytes: nonnegative(object(j.machinePeaks).minWorktreeFreeBytes),
            memoryUsedBytes: nonnegative(object(j.machinePeaks).memoryUsedBytes),
            tempUsedBytes: nonnegative(object(j.machinePeaks).tempUsedBytes),
            worktreeUsedBytes: nonnegative(object(j.machinePeaks).worktreeUsedBytes),
            cpuPercent: nullable(object(j.machinePeaks).cpuPercent),
          }
        : null,
    backoffs: list(j.backoffs, (v) => {
      const b = object(v);
      return {
        at: nonnegative(b.at),
        provider: str(b.provider),
        reason: text(b.reason, "backoff"),
        limit: nullable(b.limit),
      };
    }),
    jobId: id(j.jobId),
    planId: j.planId === null ? null : fingerprint(j.planId),
    elapsedS: nonnegative(j.elapsedS),
    overrun: j.overrun === true,
    basis: list(j.basis, (v) => text(v, "basis")),
    finish: range(j.finish),
    sessions: list(j.sessions, parseSession),
    kind,
    pid: j.pid,
    ...status(state, text(j.reason, "reason"), nullable(j.endedAt)),
    limits: j.limits === null ? null : parseLimits(j.limits),
    phase,
    startedAt: nonnegative(j.startedAt),

    heartbeatAt: nonnegative(j.heartbeatAt),
    questions: list(j.questions, id),
    runIds: list(j.runIds, id),
    eval: j.eval === null ? null : id(j.eval),
    panel: j.panel === null ? null : id(j.panel),
    budgetUsd: nullable(j.budgetUsd),
    estimatedUsd: nullable(j.estimatedUsd),
    spentUsd: nonnegative(j.spentUsd),
    lastEvent: text(j.lastEvent, "last event"),
    cells: parseProgress(j.cells, (v) => ({
      ...workIdentity(v),
      case: id(v.case),
      variant: id(v.variant),
      startedAt: nonnegative(v.startedAt),
    })),
    votes: parseProgress(j.votes, (v) => ({
      ...workIdentity(v),
      case: id(v.case),
      judge: id(v.judge),
      lensKey: v.lensKey === undefined ? undefined : fingerprint(v.lensKey),
      startedAt: nonnegative(v.startedAt),
    })),
  };
}
export function listJobs(root: string, now = Date.now()) {
  const dir = jobDir(root);
  const jobs = files(dir, ".json").map((name): Job => {
    const value = parseJob(JSON.parse(readFileSync(join(dir, name), "utf8")));
    if (value.jobId + ".json" !== name) {
      throw Error("Invalid job file");
    }
    return value;
  });
  return jobHistory(jobs, now, alive);
}
export function startJob(root: string, kind: Job["kind"]) {
  let current = newJob(kind, crypto.randomUUID(), process.pid, Date.now());
  const sample = sampler(),
    first = sample();
  current.machinePeaks = peaks(first, first);
  function measure() {
    const s = sample();
    current.machinePeaks = peaks(first, s, current.machinePeaks);
    return s.pressure;
  }
  const path = join(jobDir(root), current.jobId + ".json");
  function publish(change?: Parameters<typeof progress>[2]) {
    current = progress(current, Date.now(), change);
    atomic(path, JSON.stringify(current));
  }
  publish();
  let queue: Array<TimedItem> = [];
  function update() {
    if (queue.length) {
      const now = Date.now();
      Object.assign(current, forecast(queue, now, (now - current.startedAt) / 1000));
    }
  }
  const timer = setInterval(() => {
    measure();
    publish();
  }, 2000);
  return {
    jobId: current.jobId,
    pressure: () => sample().pressure,
    backoff: (b: Backoff) => {
      current.backoffs.push(b);
      if (!b.provider) {
        current.reason = `Waiting: ${b.reason}`;
      }
      publish();
    },
    schedule(items: Array<TimedItem>, config: Limits) {
      current.limits = config;
      queue = items;
      update();
      publish();
    },
    plan: (plan: JobPlan) => publish({ plan }),
    start(item: { model: string; case: Id } & ({ variant: Id } | { judge: Id; lensKey?: string })) {
      const active = queue.find(
        (i) =>
          i.startedAt === undefined &&
          i.model === item.model &&
          i.case === item.case &&
          i.role === ("judge" in item ? "judge" : "review"),
      );
      const work = {
        ...item,
        case: kind === "reference" ? id("reference") : item.case,
        ...modelIdentity(item.model),
        startedAt: Date.now(),
        duration: active?.finish ?? null,
        basis: active?.basis ?? "no history",
      };
      if (active) {
        active.startedAt = work.startedAt;
      }
      publish({ work, state: "running", reason: "dispatch" });
      return Object.assign(
        (result: WorkEnd, metrics?: SessionTreeMetrics, invalidSession?: string) => {
          if (kind === "reference" && invalidSession) {
            const session = current.sessions.find((s) => s.sessionId === invalidSession);
            if (session) {
              session.status = "invalid";
            }
          }
          if (active) {
            queue = queue.filter((i) => i !== active);
            if (current.finish && (Date.now() - current.startedAt) / 1000 > current.finish.p90S) {
              current.overrun = true;
            }
            update();
          }
          publish({ work, state: result, reason: result, metrics });
        },
        {
          observe(this: void, data: Snapshot) {
            const observedAt = Date.now();
            const sessions = data.sessions.map((s) => ({
              ...s,
              startedAt: s.parentId ? s.startedAt : work.startedAt,
              endedAt: s.parentId ? s.endedAt : s.status === "running" ? null : observedAt,
              serverId: data.serverId ?? null,
              firstTokenAt: data.firstTokenAt ?? null,
              footprint: s.parentId ? null : (data.footprint ?? null),
              case: work.case,
              role: s.parentId ? "subagent" : "judge" in item ? "judge" : "review",
              model: s.model ?? (s.parentId ? null : item.model),
              observedAt,
            }));
            current.sessions = [
              ...current.sessions.filter((s) => s.rootId !== sessions[0].rootId),
              ...sessions,
            ];
            if (!data.footprint || sessions[0].status !== "running") {
              publish();
            }
          },
        },
      );
    },
    end(end: JobEnd, reason?: string) {
      clearInterval(timer);
      measure();
      publish({ end, reason });
    },
  };
}
export type JobWriter = ReturnType<typeof startJob>;

// Follow the nearest existing ancestor until the first writer creates the directory.
// Invalidate on attachment too: atomic publication may already have finished.
export function watchResults(
  root: string,
  kind:
    | "jobs"
    | "runs"
    | "room"
    | "questions"
    | "audits"
    | "definitions"
    | "variants"
    | "panels"
    | "process-references",
  notify: () => void,
) {
  const target = kind === "jobs" ? jobDir(root) : join(root, kind === "room" ? "runs/.room" : kind);
  let watcher: ReturnType<typeof watch> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  function scheduleExpiry() {
    if (kind !== "jobs") {
      return;
    }
    clearTimeout(expiry);
    const now = Date.now();
    let active: Array<Job>;
    try {
      active = listJobs(root, now).running;
    } catch {
      // The API reports unreadable history. Keep the stream alive for the next repair.
      return;
    }
    if (active.length) {
      const delay = Math.max(
        1000,
        Math.min(...active.map((j) => j.heartbeatAt + staleAfterMs + 1 - now)),
      );
      expiry = setTimeout(() => {
        notify();
        scheduleExpiry();
      }, delay);
    }
  }
  function changed() {
    clearTimeout(timer);
    timer = setTimeout(() => {
      notify();
      scheduleExpiry();
    }, 80);
  }
  function attach() {
    let dir = target;
    while (!existsSync(dir)) {
      dir = dirname(dir);
    }
    const ready = dir === target;
    const child = join(dir, relative(dir, target).split(sep)[0]);
    watcher = watch(
      dir,
      { recursive: ready && (kind === "runs" || kind === "definitions" || kind === "audits") },
      (_, file) => {
        if (!ready) {
          if (existsSync(child)) {
            watcher?.close();
            attach();
            if (existsSync(target)) {
              changed();
            }
          }
          return;
        }
        if (
          !file ||
          (kind !== "runs"
            ? /\.(?:json|md|yaml)$/.test(file)
            : /^(?:[^/]+\/)?(?:run|(?:trials|grades|pairs|listwise|attempts|build-checks|lens-sessions|lens-proofs)\/[^/]+)\.json$/.test(
                file,
              ))
        ) {
          changed();
        }
      },
    );
    if (!ready && existsSync(child)) {
      watcher.close();
      attach();
      if (existsSync(target)) {
        changed();
      }
    }
  }
  attach();
  scheduleExpiry();
  return () => {
    watcher?.close();
    clearTimeout(timer);
    clearTimeout(expiry);
  };
}

export function quotaReleases(root: string) {
  const folder = join(root, "runs/.quota-releases");
  return new Map(
    files(folder, ".json").map(
      (file) =>
        [
          id(file.slice(0, -5)),
          quotaTime(JSON.parse(readFileSync(join(folder, file), "utf8"))),
        ] as const,
    ),
  );
}
export function releaseQuota(root: string, provider: Id) {
  if (process.getuid?.() !== statSync(root).uid) {
    throw Error("Only the Office Evals library owner may release quota holds");
  }
  const at = Date.now();
  atomic(join(root, "runs/.quota-releases", provider + ".json"), JSON.stringify(at));
  return { provider, at };
}
