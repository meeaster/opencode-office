import { tokenLike } from "./redact.ts";
import {
  originalOrchestration,
  orchestration,
  answerSources,
  answerStatuses,
  failureReasons,
} from "./types.ts";
import type {
  Answered,
  SessionTreeMetrics,
  ModelUsage,
  Expectation,
  Findings,
  FalseAlarm,
  RunSpec,
  TrialOutcome,
  Trial,
  GradeRecord,
  QuotaExhausted,
  Check,
  BuildSpec,
  Case,
  Environment,
  Id,
  Json,
  Location,
  Judge,
  Panel,
  Variant,
} from "./types.ts";
import { trialKey } from "./matrix.ts";
import { correctClaudeCosts } from "./metrics.ts";
export class InputError extends Error {}
function fail(message: string): never {
  throw new InputError(message);
}
export function text(x: unknown, name: string) {
  if (typeof x !== "string" || !x.trim() || x.includes("\0")) {
    fail(`Expected nonempty ${name}`);
  }
  return x;
}
function isId(s: string): s is Id {
  return /^[a-zA-Z0-9][\w.-]*$/.test(s) && !s.includes("__") && !s.endsWith("_");
}
export function id(x: unknown): Id {
  const s = text(x, "id");
  if (!isId(s) || tokenLike(s)) {
    fail("Invalid id");
  }
  return s;
}
export function positive(x: unknown, name: string) {
  if (typeof x !== "number" || !Number.isSafeInteger(x) || x < 1 || x > 2_147_483) {
    fail(`Expected positive integer for ${name}`);
  }
  return x;
}
function path(x: unknown) {
  const s = text(x, "relative path");
  if (s.split("/").some((p) => !p || [".", "..", ".git"].includes(p))) {
    fail(`Unsafe path: ${s}`);
  }
  return s;
}
function location(x: unknown): Location {
  if (typeof x === "string" && x.startsWith("/")) {
    return `/${path(x.slice(1))}`;
  }
  return id(x);
}
function skill(x: unknown): Location {
  const value = location(x);
  if (value.startsWith("/") && !value.endsWith("/SKILL.md")) {
    fail("Expected absolute path to SKILL.md");
  }
  return value;
}
function mapping(x: unknown): x is Record<string, Json> {
  return x !== null && typeof x === "object" && !Array.isArray(x);
}
export function object(x: unknown, keys?: string) {
  if (!mapping(x)) {
    fail("Expected mapping");
  }
  if (keys) {
    for (const k of Object.keys(x)) {
      if (!keys.split(" ").includes(k)) {
        fail(`Unexpected field: ${k}`);
      }
    }
  }
  return x;
}
export function list<T>(x: unknown, parse: (x: unknown) => T): Array<T> {
  if (!Array.isArray(x)) {
    fail("Expected list");
  }
  return x.map(parse);
}
export function unique<T>(items: Array<T>, key: (v: T) => string) {
  const seen = new Set<string>();
  for (const item of items) {
    const k = key(item);
    if (seen.has(k)) {
      fail(`Duplicate: ${k}`);
    }
    seen.add(k);
  }
  return items;
}
function named<T extends { id: Id }>(x: unknown, parse: (x: unknown) => T) {
  return unique(list(x, parse), (v) => v.id);
}
export function yaml<T>(raw: string, parse: (x: unknown) => T): T {
  let value: unknown;
  try {
    value = Bun.YAML.parse(raw);
  } catch {
    fail("Invalid YAML or JSON");
  }
  return parse(value);
}
export function parseAxes(x: unknown) {
  const entries = Object.entries(object(x));
  if (!entries.length) {
    fail("Empty axes");
  }
  return Object.fromEntries(entries.map(([k, v]) => [id(k), id(v)]));
}
function confidenceLabel(value: Json | undefined): "low" | "medium" | "high" | undefined {
  if (value === undefined || value === "low" || value === "medium" || value === "high") {
    return value;
  }
  return fail("Invalid defect confidence");
}
function expectation(x: unknown): Expectation {
  const e = object(x);
  const acceptable =
    e.acceptable === undefined
      ? undefined
      : named(e.acceptable, (v) => {
          const a = object(v, "id description why");
          return {
            id: id(a.id),
            description: text(a.description, "description"),
            why: text(a.why, "why"),
          };
        });
  if (e.kind === "clean") {
    object(e, "kind provisional acceptable");
    if (e.provisional !== undefined && typeof e.provisional !== "boolean") {
      fail("Expected provisional boolean");
    }
    return { kind: e.kind, acceptable, provisional: e.provisional };
  }
  object(e, "kind defects acceptable");
  if (e.kind !== "defects") {
    fail("Invalid expectation");
  }
  const defects = named(e.defects, (v) => {
    const d = object(
      v,
      "id description evidence addedAfter reason relabeledAfter evidenceKind confidence",
    );
    if (
      (d.addedAfter !== undefined || d.relabeledAfter !== undefined) &&
      (d.evidence === undefined || d.reason === undefined)
    ) {
      fail("A revised defect needs evidence and a reason");
    }
    return {
      id: id(d.id),
      description: text(d.description, "description"),
      evidence: d.evidence === undefined ? undefined : text(d.evidence, "evidence"),
      relabeledAfter: d.relabeledAfter === undefined ? undefined : id(d.relabeledAfter),
      evidenceKind: d.evidenceKind === undefined ? undefined : id(d.evidenceKind),
      confidence: confidenceLabel(d.confidence),
      addedAfter: d.addedAfter === undefined ? undefined : id(d.addedAfter),
      reason: d.reason === undefined ? undefined : text(d.reason, "reason"),
    };
  });
  if (!defects.length) {
    fail("Empty defects");
  }
  if (acceptable?.some((a) => defects.some((d) => d.id === a.id))) {
    fail("Overlapping acceptable and defect ids");
  }
  return { kind: e.kind, defects, acceptable };
}
export function findings(s: Record<string, Json>, expect?: Expectation): Findings {
  if (
    !expect &&
    s.acceptable === undefined &&
    s.defects === undefined &&
    s.falseAlarms === undefined
  ) {
    return {
      defects: null,
      falseAlarms: null,
      missingReason: "Score only; no answer key requested",
    };
  }
  const defects = named(s.defects, (v) => {
    const defect = object(v, "id found");
    if (typeof defect.found !== "boolean") {
      fail("Expected found boolean");
    }
    return { id: id(defect.id), found: defect.found };
  });
  if (expect) {
    const known = expect.kind === "defects" ? expect.defects : [];
    if (defects.length !== known.length || known.some((d) => !defects.some((v) => v.id === d.id))) {
      fail("Expected one verdict per known defect");
    }
  }
  const falseAlarms = list(s.falseAlarms, (v): FalseAlarm => {
    const alarm = object(v, "severity text");
    if (alarm.severity !== "important" && alarm.severity !== "nit") {
      fail("Invalid false alarm severity");
    }
    return { severity: alarm.severity, text: text(alarm.text, "alarm") };
  });
  if (s.acceptable === undefined && !expect?.acceptable?.length) {
    return { defects, falseAlarms };
  }
  const acceptable = unique(list(s.acceptable, id), (v) => v);
  if (
    acceptable.some(
      (key) =>
        defects.some((d) => d.id === key) ||
        (expect && !expect.acceptable?.some((a) => a.id === key)),
    )
  ) {
    fail("Unexpected acceptable finding");
  }
  return { defects, falseAlarms, acceptable };
}
export function changeKind(value: unknown): Case["changeKind"] {
  if (value === undefined || value === "production" || value === "tests" || value === "docs") {
    return value;
  }
  return fail("Expected production, tests or docs");
}
function buildSpec(x: unknown): BuildSpec {
  const b = object(x, "image dependencies limits checks checksSha256");
  const image = text(b.image, "image");
  if (!/^sha256:[a-f0-9]{64}$/.test(image)) {
    fail("Expected a local Docker image ID");
  }
  const deps = b.dependencies === undefined ? undefined : object(b.dependencies, "archive sha256");
  const limits = object(b.limits ?? {}, "timeoutSeconds memoryMiB cpus");
  const checks = named(b.checks, (v) => {
    const c = object(v, "id behavior essential tests command timeoutSeconds");
    if (typeof c.essential !== "boolean") {
      fail("Expected essential true or false");
    }
    return {
      id: id(c.id),
      behavior: text(c.behavior, "behavior"),
      essential: c.essential,
      tests: positive(c.tests, "tests"),
      command: text(c.command, "command"),
      timeoutSeconds: positive(c.timeoutSeconds ?? 120, "timeoutSeconds"),
    };
  });
  if (!checks.some((c) => c.essential)) {
    fail("Expected at least one essential check");
  }
  return {
    image,
    dependencies: deps && {
      archive: path(deps.archive),
      sha256: fingerprint(deps.sha256),
    },
    limits: {
      timeoutSeconds: positive(limits.timeoutSeconds ?? 1800, "timeoutSeconds"),
      memoryMiB: positive(limits.memoryMiB ?? 6144, "memoryMiB"),
      cpus: positive(limits.cpus ?? 4, "cpus"),
    },
    checks,
    checksSha256: b.checksSha256 === undefined ? undefined : fingerprint(b.checksSha256),
  };
}
export function parseCase(value: unknown): Case {
  const c = object(
    value,
    "id prompt source workspace packets checks rubric expect size changeKind build",
  );
  if (c.build !== undefined) {
    if (!Array.isArray(c.workspace) || c.workspace.length !== 1) {
      fail("A build case needs exactly one repository");
    }
    const empty = (v: unknown) => v === undefined || (Array.isArray(v) && !v.length);
    if (!empty(c.packets) || !empty(c.checks) || c.expect !== undefined) {
      fail("A build case cannot have packets, expect or ordinary checks");
    }
  }
  const rubric = c.rubric === undefined ? undefined : object(c.rubric, "criteria notes");
  const criteria = rubric && list(rubric.criteria, (v) => text(v, "criterion"));
  if (criteria && !criteria.length) {
    fail("Empty criteria");
  }
  return {
    id: id(c.id),
    changeKind: changeKind(c.changeKind),
    size: c.size === undefined ? undefined : positive(c.size, "lines changed"),
    expect: c.expect === undefined ? undefined : expectation(c.expect),
    prompt: text(c.prompt, "prompt"),
    source:
      c.source === undefined
        ? undefined
        : typeof c.source === "string"
          ? text(c.source, "source")
          : object(c.source),
    workspace: unique(
      list(c.workspace === undefined ? [] : c.workspace, (v) => {
        const w = object(v, "repo ref");
        return { repo: location(w.repo), ref: text(w.ref, "ref") };
      }),
      (w) => w.repo.slice(w.repo.lastIndexOf("/") + 1),
    ),
    packets: list(c.packets === undefined ? [] : c.packets, (v) => {
      const p = object(v, "from to sha256");
      return {
        from: path(p.from),
        to: path(p.to),
        sha256: p.sha256 === undefined ? undefined : text(p.sha256, "packet digest"),
      };
    }),
    checks: named(c.checks === undefined ? [] : c.checks, (v) => {
      const h = object(v, "id command timeoutSeconds");
      return {
        id: id(h.id),
        command: text(h.command, "command"),
        timeoutSeconds:
          h.timeoutSeconds === undefined ? undefined : positive(h.timeoutSeconds, "timeoutSeconds"),
      };
    }),
    rubric:
      rubric && criteria
        ? { criteria, notes: rubric.notes === undefined ? undefined : text(rubric.notes, "notes") }
        : undefined,
    build: c.build === undefined ? undefined : buildSpec(c.build),
  };
}
function environment(x: unknown): Environment {
  const e = object(x);
  if (e.kind === "personal") {
    object(e, "kind");
    return { kind: e.kind };
  }
  object(e, "kind skills instructions mcps projectConfig");
  if (e.kind !== "minimal" || (e.projectConfig !== "inherit" && e.projectConfig !== "disable")) {
    fail("Invalid environment kind or projectConfig");
  }
  return {
    kind: e.kind,
    projectConfig: e.projectConfig,
    skills: list(e.skills, skill),
    mcps: list(e.mcps, id),
    instructions: list(e.instructions, path),
  };
}
export function parseJudge(x: unknown, variant = false): Judge {
  const j = object(
    x,
    variant ? "id model agent environment axes builder orchestration" : "id model agent",
  );
  const model = text(j.model, "model");
  if (tokenLike(model) || !/^[\w.-]+\/[^\s#]+(#[^\s#]+)?$/.test(model)) {
    fail("Expected provider/model");
  }
  const agent = j.agent === undefined ? undefined : text(j.agent, "agent");
  if (agent && tokenLike(agent)) {
    throw new InputError("Invalid agent");
  }
  return { id: id(j.id), model, agent };
}
export function parseVariant(x: unknown): Variant {
  const { axes, builder, orchestration: saved } = object(x);
  const main = parseJudge(x, true);
  const instruction =
    JSON.stringify(saved) === JSON.stringify(originalOrchestration)
      ? originalOrchestration
      : orchestration;
  if (
    saved !== undefined &&
    (builder === undefined || JSON.stringify(saved) !== JSON.stringify(instruction))
  ) {
    fail("Unknown orchestration instruction");
  }
  const worker =
    builder === undefined ? undefined : parseJudge({ id: main.id, model: builder }).model;
  if (
    worker &&
    (main.agent ||
      !worker.includes("#") ||
      !main.model.includes("#") ||
      worker.split("#")[0] === main.model.split("#")[0])
  ) {
    fail("Orchestration requires distinct models with explicit efforts and no agent override");
  }
  return {
    ...main,
    builder: worker,
    orchestration: worker ? instruction : undefined,
    axes: axes === undefined ? undefined : parseAxes(axes),
    environment: environment(object(x).environment),
  };
}
export function parsePanel(x: unknown): Panel {
  const p = object(x, "id judges alsoCount processReference");
  const judges = named(p.judges, (v) => parseJudge(v));
  if (!judges.length) {
    fail("Empty judge panel");
  }
  const alsoCount =
    p.alsoCount === undefined ? undefined : named(p.alsoCount, (v) => parseJudge(v));
  if (
    alsoCount?.some((a) =>
      judges.some((j) => j.id === a.id || (j.model === a.model && j.agent === a.agent)),
    )
  ) {
    fail("A judge is either asked or only counted");
  }
  return {
    id: id(p.id),
    judges,
    alsoCount,
    processReference: p.processReference === undefined ? undefined : path(p.processReference),
  };
}

export function parseSpec(value: unknown): RunSpec {
  const s = object(value, "cases variants eval timeout reps questions cells");
  const cases = named(s.cases, parseCase),
    variants = named(s.variants, parseVariant);
  if (cases.some((c) => c.packets.some((p) => !p.sha256 || !/^[a-f0-9]{64}$/.test(p.sha256)))) {
    fail("Expected pinned packet digest");
  }
  if (cases.some((c) => c.build && !c.build.checksSha256)) {
    fail("Expected pinned build checks");
  }
  if (variants.some((v) => v.builder) && cases.some((c) => !c.build)) {
    fail("A builder requires a feature build");
  }
  if (new Set(cases.map((c) => !c.build)).size > 1) {
    fail("An experiment cannot mix build and review cases");
  }
  const cells = unique(
    list(s.cells, (v) => {
      const cell = object(v, "caseId variantId rep");
      const caseId = id(cell.caseId),
        variantId = id(cell.variantId);
      if (!cases.some((c) => c.id === caseId) || !variants.some((v) => v.id === variantId)) {
        fail("Unknown planned case or setup");
      }
      return { caseId, variantId, rep: positive(cell.rep, "rep") };
    }),
    trialKey,
  );
  return {
    cells,
    questions: unique(list(s.questions, id), (v) => v),
    eval: id(s.eval),
    cases,
    variants,
    reps: positive(s.reps, "reps"),
    timeout: positive(s.timeout, "timeout"),
  };
}
function number(value: unknown) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    fail("Expected finite number");
  }
  return value;
}
function string(value: unknown) {
  if (typeof value !== "string") {
    fail("Expected string");
  }
  return value;
}
function interrupted(o: Record<string, Json>) {
  return {
    sessionId: o.sessionId === undefined ? undefined : string(o.sessionId),
    metrics: o.metrics === undefined ? undefined : parseMetrics(o.metrics),
  };
}
export function quotaTime(value: unknown) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    fail("Invalid quota timestamp");
  }
  return value;
}
export function quota(o: Record<string, Json>): QuotaExhausted {
  const provider = text(o.provider, "provider");
  const model = text(o.model, "model");
  if (
    !model.startsWith(`${provider}/`) ||
    provider.includes("/") ||
    model.length <= provider.length + 1
  ) {
    fail("Invalid quota provider/model");
  }
  return {
    ...interrupted(o),
    status: "quota_exhausted",
    provider,
    model,
    wallMs: number(o.wallMs),
    message: text(o.message, "quota message"),
    resetsAt: o.resetsAt === undefined ? undefined : quotaTime(o.resetsAt),
  };
}
function usageCount(value: unknown) {
  const n = number(value);
  if (n < 0 || !Number.isSafeInteger(n)) {
    fail("Expected a nonnegative usage count");
  }
  return n;
}
function usageCost(item: Record<string, Json>) {
  const reportedCost = number(item.reportedCost);
  const estimatedCost = number(item.estimatedCost);
  if (reportedCost < 0 || estimatedCost < 0 || !Number.isFinite(reportedCost + estimatedCost)) {
    fail("Expected finite nonnegative usage costs");
  }
  return { reportedCost, estimatedCost };
}
function parseTokens(value: unknown) {
  const t = object(value);
  return {
    input: usageCount(t.input),
    output: usageCount(t.output),
    reasoning: usageCount(t.reasoning),
    cacheRead: usageCount(t.cacheRead),
    cacheWrite: usageCount(t.cacheWrite),
  };
}
export function parseMetrics(value: unknown): SessionTreeMetrics {
  const m = object(value);
  if (typeof m.partial !== "boolean") {
    fail("Expected metrics.partial");
  }
  return correctClaudeCosts({
    tokens: parseTokens(m.tokens),
    ...usageCost(m),
    errors: usageCount(m.errors),
    toolCalls: usageCount(m.toolCalls),
    subagents: usageCount(m.subagents),
    partial: m.partial,
    partialReasons: list(m.partialReasons, string),
    byModel: list(m.byModel, (v): ModelUsage => {
      const item = object(v);
      if (item.billing !== "api" && item.billing !== "subscription" && item.billing !== "unknown") {
        fail("Invalid billing mode");
      }
      return {
        model: text(item.model, "model"),
        billing: item.billing,
        tokens: parseTokens(item.tokens),
        ...usageCost(item),
        ...(item.cacheLifetime === "assumed" || item.cacheLifetime === "recorded"
          ? { cacheLifetime: item.cacheLifetime, cacheWriteUsd: number(item.cacheWriteUsd) }
          : {}),
      };
    }),
  });
}
function outcome(value: unknown): TrialOutcome {
  const o = object(value);
  const wallMs = number(o.wallMs);
  switch (o.status) {
    case "quota_exhausted":
      return quota(o);
    case "timed_out":
      return {
        status: o.status,
        wallMs,
        ...interrupted(o),
        partialOutputPath:
          o.partialOutputPath === undefined ? undefined : path(o.partialOutputPath),
      };
    case "failed": {
      const reason = failureReasons.find((value) => value === o.reason);
      if (!reason) {
        fail("Invalid failure reason");
      }
      return {
        status: o.status,
        wallMs,
        ...interrupted(o),
        exitCode: o.exitCode === null ? null : number(o.exitCode),
        reason,
      };
    }
    case "completed": {
      return {
        status: o.status,
        wallMs,
        sessionId: text(o.sessionId, "sessionId"),
        outputPath: path(o.outputPath),
        diffPath: o.diffPath === undefined ? undefined : path(o.diffPath),
        metrics: parseMetrics(o.metrics),
      };
    }
    default:
      return fail("Unknown trial outcome");
  }
}
export function parseAnswered(value: unknown): Answered {
  const m = object(value);
  const status = answerStatuses.find((v) => v === m.status);
  const source = m.source === null ? null : answerSources.find((v) => v === m.source);
  if (!status || source === undefined) {
    fail("Invalid answering model");
  }
  return {
    requested: text(m.requested, "requested model"),
    answered: list(m.answered, (v) => {
      const a = object(v);
      return { model: text(a.model, "model"), responses: usageCount(a.responses) };
    }),
    auxiliary:
      m.auxiliary === null
        ? null
        : list(m.auxiliary, (v) => {
            const a = object(v);
            return { model: text(a.model, "model"), purpose: text(a.purpose, "purpose") };
          }),
    status,
    source,
  };
}
// Older records have none, and a damaged one must not hide a paid result.
export function recordedAnswer(value: unknown) {
  try {
    return value === undefined ? undefined : parseAnswered(value);
  } catch {
    return undefined;
  }
}
function timestamp(row: Record<string, Json>) {
  const createdAt = row.createdAt === null ? null : number(row.createdAt);
  const missingReason =
    createdAt === null || row.metrics === null || row.wallMs === null || row.sessionId === null
      ? text(row.missingReason, "missingReason")
      : undefined;
  return { createdAt, missingReason };
}
export function parseTrial(value: unknown): Trial {
  const t = object(value);
  return {
    ...timestamp(t),
    caseId: id(t.caseId),
    variantId: id(t.variantId),
    rep: positive(t.rep, "rep"),
    answered: recordedAnswer(t.answered),
    outcome: outcome(t.outcome),
  };
}
export function parseChecks(value: unknown): Array<Check> {
  return list(value, (v): Check => {
    const c = object(v);
    if (c.status !== "passed" && c.status !== "failed" && c.status !== "timed_out") {
      fail("Unknown check status");
    }
    return {
      trialKey: string(c.trialKey),
      id: id(c.id),
      status: c.status,
      wallMs: number(c.wallMs),
      output: string(c.output),
    };
  });
}
export function fingerprint(value: unknown) {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) {
    fail("Expected SHA-256 digest");
  }
  return value;
}
export function parseGradePlan(g: Record<string, Json>) {
  if (!Number.isSafeInteger(g.draw) || !Number.isSafeInteger(g.seed)) {
    fail("Expected integer draw and seed");
  }
  const plan = {
    promptVersion: text(g.promptVersion, "promptVersion"),
    answerKeyVersion: text(g.answerKeyVersion, "answerKeyVersion"),
    draw: number(g.draw),
    answered: recordedAnswer(g.answered),
    ...timestamp(g),
    panel: id(g.panel),
    judge: parseJudge(g.judge),
    seed: number(g.seed),
    processRef: fingerprint(g.processRef),
    packetDigest: fingerprint(g.packetDigest),
    unblind: Object.fromEntries(
      Object.entries(object(g.unblind)).map(([label, key]) => [label, string(key)]),
    ),
  };
  return plan;
}
export function parseGrade(value: unknown): GradeRecord {
  const g = object(value);
  const plan = parseGradePlan(g);
  if (g.status === "quota_exhausted") {
    if (g.model !== plan.judge.model || !Array.isArray(g.scores) || g.scores.length) {
      fail("Invalid quota grade");
    }
    return { ...plan, ...quota(g), scores: [] as const };
  }
  if (g.status !== "completed") {
    fail("Unknown grade status");
  }
  return {
    ...plan,
    status: "completed",
    sessionId: g.sessionId === null ? null : text(g.sessionId, "sessionId"),
    wallMs: g.wallMs === null ? null : number(g.wallMs),
    metrics: g.metrics === null ? null : parseMetrics(g.metrics),
    scores: list(g.scores, (v) => {
      const s = object(v);
      return {
        ...(s.defects === null && s.falseAlarms === null
          ? {
              defects: null,
              falseAlarms: null,
              missingReason: text(s.missingReason, "missingReason"),
            }
          : Array.isArray(s.defects)
            ? findings(s)
            : fail("Expected recorded findings or explicit null")),
        voteId: text(s.voteId, "voteId"),
        trialKey: string(s.trialKey),
        score: number(s.score),
        reason: string(s.reason),
      };
    }),
  };
}
