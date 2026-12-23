import {
  fingerprint,
  id,
  list,
  object,
  parseAnswered,
  parseMetrics,
  positive,
  quotaTime,
  text,
  InputError,
} from "./parse.ts";
import { sha256 } from "./identity.ts";
import type { Mention } from "./patch.ts";
import { failureReasons } from "./types.ts";
import type { CacheLifetimes } from "./metrics.ts";
import type { Answered, BuildSpec, Id, Json, SessionTreeMetrics, TrialOutcome } from "./types.ts";

export const buildMethod = "build-v1";
export const checksMethod = "build-checks-v1";

const endings = ["finished", "failed", "timed_out", "interrupted", "quota_exhausted"] as const;
const missingPatch = ["too_large", "contains_credential", "capture_failed"] as const;
const applied = ["applied", "invalid", "no_patch", "unmodified", "not_checked"] as const;
const statuses = ["passed", "failed", "did_not_run"] as const;
const reasons = [
  "test_failed",
  "nonzero_exit",
  "no_report",
  "invalid_report",
  "wrong_test_count",
  "timed_out",
  "patch_invalid",
  "no_patch",
  "interrupted",
  "runner_error",
] as const;
const cleanups = ["removed", "failed"] as const;

export type BuildPatch =
  | {
      status: "saved";
      path: string;
      sha256: string;
      bytes: number;
      files: number;
      added: number;
      removed: number;
    }
  | { status: "no_change" }
  | { status: "unavailable"; reason: (typeof missingPatch)[number] };
const violations = [
  "wrong_orchestrator",
  "wrong_builder",
  "no_delegation",
  "unverified_roles",
  "orchestrator_shell_change", // Historical v1 records.
  "orchestrator_edit",
] as const;
type Violation = (typeof violations)[number];
function shellChange(value: unknown) {
  const row = object(value);
  return {
    command: text(row.command, "shell command"),
    paths: list(row.paths, (p) => text(p, "changed path")),
  };
}
export type Roles = {
  shellChanges?: Array<ReturnType<typeof shellChange>>;
  builder: Answered;
  usage: { orchestrator: SessionTreeMetrics; builder: SessionTreeMetrics };
  violation: Violation | null;
};
export type RoleSession = {
  id: string;
  parent: string | null;
  agent: string;
  models: Array<string>;
  responses: Array<string>;
};
export function checkRoles(
  main: string,
  worker: string,
  sessions: Array<RoleSession>,
  shell: string,
) {
  const roots = sessions.filter((s) => !s.parent),
    children = sessions.filter((s) => s.parent);
  const answer = (model: string, rows: Array<RoleSession>) =>
    answeredBy(
      model,
      rows.flatMap((s) => s.responses),
      model.startsWith("claude-agent/") ? "claude-transcript" : "provider-response",
    );
  const answered = answer(main, roots),
    builder = answer(worker, children);
  const checks = shell.trim().split("\n");
  const shellChanges: NonNullable<Roles["shellChanges"]> = [];
  let incomplete = false;
  for (const line of checks) {
    if (["ready", "start", "clean", "edit"].includes(line)) {
      continue;
    }
    try {
      shellChanges.push(shellChange(JSON.parse(line)));
    } catch {
      // A partial log must not discard the session tree and its usage.
      incomplete = true;
    }
  }
  function violation(): Violation | null {
    if (roots.length !== 1) {
      return "unverified_roles";
    }
    if (
      roots[0].agent !== "orchestrator" ||
      roots[0].models.some((m) => m !== main) ||
      wrongModel(answered)
    ) {
      return "wrong_orchestrator";
    }
    if (!children.length) {
      return "no_delegation";
    }
    if (
      children.some(
        (s) =>
          s.parent !== roots[0].id || s.agent !== "builder" || s.models.some((m) => m !== worker),
      ) ||
      wrongModel(builder)
    ) {
      return "wrong_builder";
    }
    if (checks.includes("edit")) {
      return "orchestrator_edit";
    }
    if (
      incomplete ||
      checks[0] !== "ready" ||
      checks.filter((x) => x === "start").length !==
        checks.filter((x) => x === "clean").length + shellChanges.length ||
      sessions.some((s) => !s.models.length || !s.responses.length)
    ) {
      return "unverified_roles";
    }
    return null;
  }
  return { answered, builder, violation: violation(), shellChanges };
}
function parseRoles(x: unknown): Roles {
  const r = object(x),
    usage = object(r.usage);
  return {
    builder: parseAnswered(r.builder),
    shellChanges: r.shellChanges === undefined ? undefined : list(r.shellChanges, shellChange),
    usage: { orchestrator: parseMetrics(usage.orchestrator), builder: parseMetrics(usage.builder) },
    violation: optional(r.violation, (v) => choice(violations, v, "role violation")),
  };
}
export type BuildRecord = {
  roles?: Roles;
  method: typeof buildMethod;
  trialKey: string;
  createdAt: number;
  end: { status: (typeof endings)[number]; reason?: (typeof failureReasons)[number] };
  wallMs: number;
  model: Answered;
  patch: BuildPatch;
  sessionsPath: string | null;
  outputPath: string | null;
  metrics: SessionTreeMetrics | null;
  inputs: {
    caseRevision: string;
    promptSha256: string;
    containerPromptSha256?: string;
    commit: string;
    tree: string;
    image: string;
    dependenciesSha256: string | null;
    opencode: string;
  };
  network: Array<string>;
  cleanup: (typeof cleanups)[number];
};
export type CheckResult = {
  id: Id;
  behavior: string;
  essential: boolean;
  status: (typeof statuses)[number];
  reason: (typeof reasons)[number] | null;
  tests: { expected: number; ran: number; failed: number; skipped: number };
  failures: Array<string>;
  exitCode: number | null;
  wallMs: number;
  output: string;
};
export type BuildChecks = {
  method: typeof checksMethod;
  trialKey: string;
  createdAt: number;
  buildCreatedAt: number;
  patchSha256: string | null;
  checksRevision: string;
  apply: (typeof applied)[number];
  cleanup: (typeof cleanups)[number];
  checks: Array<CheckResult>;
  /** Lines of the patch that name the checks. Its passes wait until someone has looked at them. */
  mentions: Array<Mention>;
  accepted?: boolean;
};
export type SavedBuild = {
  build: BuildRecord;
  checks: BuildChecks | null;
  /** Attempts that this one replaced, newest first. They cost money too. */
  earlier: ReadonlyArray<BuildRecord>;
};

function choice<T extends string>(values: ReadonlyArray<T>, value: unknown, name: string): T {
  const found = values.find((v) => v === value);
  if (found === undefined) {
    throw new InputError(`Invalid ${name}`);
  }
  return found;
}
function count(value: unknown) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new InputError("Expected a nonnegative integer");
  }
  return value;
}
function hash(value: unknown, length: number) {
  if (typeof value !== "string" || value.length !== length || !/^[a-f0-9]+$/.test(value)) {
    throw new InputError("Expected a Git object ID");
  }
  return value;
}
function artifactPath(value: unknown) {
  if (typeof value !== "string" || !/^artifacts\/[\w.-]+$/.test(value)) {
    throw new InputError("Expected an artifact path");
  }
  return value;
}
const optional = <T>(value: unknown, parse: (v: unknown) => T) =>
  value === null ? null : parse(value);
function flag(value: unknown) {
  if (typeof value !== "boolean") {
    throw new InputError("Expected a boolean");
  }
  return value;
}
function method<T extends string>(row: Record<string, Json>, expected: T): T {
  if (row.method !== expected) {
    throw new InputError(`Expected ${expected}`);
  }
  return expected;
}

export function checksRevision(build: BuildSpec) {
  return sha256(JSON.stringify([build.checks, build.checksSha256]));
}

function patch(value: unknown): BuildPatch {
  const p = object(value);
  switch (p.status) {
    case "saved":
      return {
        status: p.status,
        path: artifactPath(p.path),
        sha256: fingerprint(p.sha256),
        bytes: count(p.bytes),
        files: count(p.files),
        added: count(p.added),
        removed: count(p.removed),
      };
    case "no_change":
      return { status: p.status };
    case "unavailable":
      return { status: p.status, reason: choice(missingPatch, p.reason, "patch reason") };
    default:
      throw new InputError("Invalid patch status");
  }
}
export function parseBuildRecord(value: unknown): BuildRecord {
  const b = object(value);
  const end = object(b.end),
    inputs = object(b.inputs);
  return {
    method: method(b, buildMethod),
    trialKey: text(b.trialKey, "trial key"),
    createdAt: quotaTime(b.createdAt),
    end: {
      status: choice(endings, end.status, "build ending"),
      reason:
        end.reason === undefined ? undefined : choice(failureReasons, end.reason, "failure reason"),
    },
    wallMs: count(b.wallMs),
    model: parseAnswered(b.model),
    roles: b.roles === undefined ? undefined : parseRoles(b.roles),
    patch: patch(b.patch),
    sessionsPath: optional(b.sessionsPath, artifactPath),
    outputPath: optional(b.outputPath, artifactPath),
    metrics: optional(b.metrics, parseMetrics),
    inputs: {
      caseRevision: fingerprint(inputs.caseRevision),
      promptSha256: fingerprint(inputs.promptSha256),
      containerPromptSha256:
        inputs.containerPromptSha256 === undefined
          ? undefined
          : fingerprint(inputs.containerPromptSha256),
      commit: hash(inputs.commit, 40),
      tree: hash(inputs.tree, 40),
      image: text(inputs.image, "image"),
      dependenciesSha256: optional(inputs.dependenciesSha256, fingerprint),
      opencode: text(inputs.opencode, "OpenCode version"),
    },
    network: list(b.network, (v) => text(v, "host")),
    cleanup: choice(cleanups, b.cleanup, "cleanup"),
  };
}
export function parseBuildChecks(value: unknown): BuildChecks {
  const b = object(value);
  return {
    method: method(b, checksMethod),
    trialKey: text(b.trialKey, "trial key"),
    createdAt: quotaTime(b.createdAt),
    buildCreatedAt: quotaTime(b.buildCreatedAt),
    patchSha256: optional(b.patchSha256, fingerprint),
    checksRevision: fingerprint(b.checksRevision),
    apply: choice(applied, b.apply, "patch application"),
    cleanup: choice(cleanups, b.cleanup, "cleanup"),
    checks: list(b.checks, (v): CheckResult => {
      const c = object(v),
        tests = object(c.tests);
      return {
        id: id(c.id),
        behavior: text(c.behavior, "behavior"),
        essential: flag(c.essential),
        status: choice(statuses, c.status, "check status"),
        reason: optional(c.reason, (r) => choice(reasons, r, "check reason")),
        tests: {
          expected: positive(tests.expected, "tests"),
          ran: count(tests.ran),
          failed: count(tests.failed),
          skipped: count(tests.skipped),
        },
        failures: list(c.failures, String),
        exitCode: optional(c.exitCode, count),
        wallMs: count(c.wallMs),
        output: typeof c.output === "string" ? c.output : "",
      };
    }),
    mentions: list(b.mentions, (v) => {
      const m = object(v, "path line text");
      return { path: text(m.path, "path"), line: positive(m.line, "line"), text: String(m.text) };
    }),
    accepted: b.accepted === undefined ? undefined : flag(b.accepted),
  };
}

export function buildEnd(outcome: TrialOutcome): BuildRecord["end"] {
  if (outcome.status === "completed") {
    return { status: "finished" };
  }
  if (outcome.status === "failed") {
    return outcome.reason === "interrupted"
      ? { status: "interrupted" }
      : { status: "failed", reason: outcome.reason };
  }
  return { status: outcome.status };
}

// Providers may answer with a dated snapshot of a version.
export const version = (model: string) => model.replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2})$/, "");
// A Claude alias such as opus asks for whichever version of that family is current.
export function asked(requested: string, answered: string) {
  const [, provider, name] = /^([^/]+)\/([^#]+)/.exec(requested) ?? [];
  return provider === "claude-agent" && /^[a-z]+$/.test(name)
    ? new RegExp(`^claude-${name}-\\d`).test(answered)
    : answered === version(name);
}
export function answeredBy(
  requested: string,
  responses: ReadonlyArray<string>,
  source: NonNullable<Answered["source"]>,
  side: Answered["auxiliary"] = null,
): Answered {
  const counts = new Map<string, number>();
  for (const model of responses) {
    counts.set(model, (counts.get(model) ?? 0) + 1);
  }
  const answered = [...counts].map(([model, n]) => ({ model, responses: n }));
  const auxiliary = side && [
    ...new Map(side.map((a) => [JSON.stringify([a.model, a.purpose]), a])).values(),
  ];
  if (!answered.length) {
    return { requested, answered, auxiliary, status: "unknown", source: null };
  }
  const versions = new Set(responses.map(version));
  return {
    requested,
    answered,
    auxiliary,
    status:
      versions.size > 1
        ? "mixed"
        : [...versions].every((v) => asked(requested, v))
          ? "match"
          : "mismatch",
    source,
  };
}
/**
 * A result that another model gave, or helped to give, can't speak for the one that was asked.
 * One whose model is unknown still counts, and is flagged. Older records name no model.
 */
export function wrongModel(answered: Answered | undefined) {
  return answered?.status === "mismatch"
    ? "wrong_model"
    : answered?.status === "mixed"
      ? "mixed_models"
      : null;
}
// OpenCode keeps a transcript only for requests that do the work, in the main
// session and in subagents, so every response here counts towards the build.
// Claude Code writes one line per content block, repeating the message ID.
export function transcriptModels(lines: string) {
  const models = new Map<string, string>();
  for (const line of lines.split("\n")) {
    try {
      const row = object(JSON.parse(line));
      const message = row.type === "assistant" ? object(row.message) : {};
      if (
        typeof message.id === "string" &&
        typeof message.model === "string" &&
        message.model !== "<synthetic>"
      ) {
        models.set(message.id, message.model);
      }
    } catch {
      // An interrupted process can leave a truncated last line.
    }
  }
  return [...models.values()];
}

/** Tokens written to Claude's cache for five minutes and for an hour, from a Claude Code transcript. */
export function cacheLifetimes(lines: string): CacheLifetimes {
  const writes = new Map<string, CacheLifetimes>();
  for (const line of lines.split("\n")) {
    try {
      const message = object(object(JSON.parse(line)).message);
      const made = object(object(message.usage).cache_creation);
      writes.set(String(message.id), {
        short: Number(made.ephemeral_5m_input_tokens) || 0,
        hour: Number(made.ephemeral_1h_input_tokens) || 0,
      });
    } catch {
      // An interrupted process can leave a truncated last line.
    }
  }
  return [...writes.values()].reduce(
    (sum, w) => ({ short: sum.short + w.short, hour: sum.hour + w.hour }),
    { short: 0, hour: 0 },
  );
}

// Side requests leave no transcript. Claude Code's exit summary may name their
// models, but it is often missing, so finding none is not evidence of none.
export function sideModels(state: string, responses: ReadonlyArray<string>): Answered["auxiliary"] {
  try {
    const found = Object.values(object(object(JSON.parse(state)).projects))
      .flatMap((p) => Object.keys(object(object(p).lastModelUsage ?? {})))
      .filter((model) => !responses.includes(model))
      .map((model) => ({ model, purpose: "unspecified" }));
    return found.length ? found : null;
  } catch {
    return null;
  }
}
// The provider hook logs one line per response with the kind of request it served.
export function loggedModels(lines: string, session?: string) {
  const rows = lines.split("\n").flatMap((line) => {
    try {
      const { model, kind, sessionID } = object(JSON.parse(line));
      return typeof model === "string" &&
        typeof kind === "string" &&
        (session === undefined || session === sessionID)
        ? [{ model, kind }]
        : [];
    } catch {
      return [];
    }
  });
  return {
    responses: rows.flatMap((r) => (r.kind === "primary" ? [r.model] : [])),
    auxiliary: rows.flatMap((r) =>
      r.kind === "primary" ? [] : [{ model: r.model, purpose: r.kind }],
    ),
  };
}

const entities: Record<string, string> = { lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" };
export function junit(xml: string) {
  const tests: Array<{ name: string; status: "passed" | "failed" | "skipped" }> = [];
  const open: Array<string> = [];
  let root: string | undefined;
  let current: (typeof tests)[number] | undefined;
  const body = xml
    .replace(/^\uFEFF?\s*<\?xml[^>]*\?>/, "")
    .replaceAll(/<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->/g, "");
  const rest = body.replaceAll(
    /<(\/?)([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>/g,
    (_, close: string, tag: string, attributes: string, empty: string) => {
      if (close) {
        if (open.pop() !== tag) {
          throw new InputError("Invalid JUnit report");
        }
      } else {
        if (!open.length) {
          if (root) {
            throw new InputError("Invalid JUnit report");
          }
          root = tag;
        }
        if (tag === "testcase") {
          const name = /\sname\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(attributes);
          current = {
            name: (name?.[1] ?? name?.[2] ?? "").replaceAll(
              /&(lt|gt|quot|apos|amp);/g,
              (_match, key: string) => entities[key],
            ),
            status: "passed",
          };
          tests.push(current);
        } else if (current && open.includes("testcase")) {
          if (tag === "failure" || tag === "error") {
            current.status = "failed";
          } else if (tag === "skipped" && current.status === "passed") {
            current.status = "skipped";
          }
        }
        if (!empty) {
          open.push(tag);
        }
      }
      return "";
    },
  );
  if (open.length || (root !== "testsuites" && root !== "testsuite") || rest.includes("<")) {
    throw new InputError("Invalid JUnit report");
  }
  return tests;
}

type Definition = BuildSpec["checks"][number];
type Attempt = {
  exitCode: number | null;
  timedOut: boolean;
  report: string | null;
  wallMs: number;
  output: string;
};
export function notRun(c: Definition, reason: NonNullable<CheckResult["reason"]>): CheckResult {
  return {
    id: c.id,
    behavior: c.behavior,
    essential: c.essential,
    status: "did_not_run",
    reason,
    tests: { expected: c.tests, ran: 0, failed: 0, skipped: 0 },
    failures: [],
    exitCode: null,
    wallMs: 0,
    output: "",
  };
}
// A pass needs positive evidence of every declared test, not merely a zero exit.
export function checkResult(c: Definition, a: Attempt): CheckResult {
  let tests: ReturnType<typeof junit> = [];
  let invalid = false;
  if (a.report !== null) {
    try {
      tests = junit(a.report);
    } catch {
      invalid = true;
    }
  }
  const failed = tests.filter((t) => t.status === "failed");
  const skipped = tests.filter((t) => t.status === "skipped").length;
  const ran = tests.length - skipped;
  const verdict = (): Pick<CheckResult, "status" | "reason"> => {
    if (a.timedOut) {
      return { status: "did_not_run", reason: "timed_out" };
    }
    if (failed.length) {
      return { status: "failed", reason: "test_failed" };
    }
    if (a.report === null || invalid) {
      return { status: "did_not_run", reason: invalid ? "invalid_report" : "no_report" };
    }
    if (a.exitCode !== 0 && ran > 0) {
      return { status: "failed", reason: "nonzero_exit" };
    }
    return ran === c.tests && a.exitCode === 0
      ? { status: "passed", reason: null }
      : { status: "did_not_run", reason: "wrong_test_count" };
  };
  return {
    ...notRun(c, "runner_error"),
    ...verdict(),
    tests: { expected: c.tests, ran, failed: failed.length, skipped },
    failures: failed.slice(0, 20).map((t) => t.name.slice(0, 200)),
    exitCode: a.exitCode,
    wallMs: a.wallMs,
    output: a.output,
  };
}

export type EligibilityReason =
  | "build_failed"
  | "build_timed_out"
  | "build_interrupted"
  | "quota_exhausted"
  | "no_change"
  | "patch_unavailable"
  | "patch_invalid"
  | Violation
  | "wrong_model"
  | "mixed_models"
  | "not_checked"
  | "stale_checks"
  | "essential_failed"
  | "essential_did_not_run"
  | "mentions_checks";
const ended = {
  finished: null,
  failed: "build_failed",
  timed_out: "build_timed_out",
  interrupted: "build_interrupted",
  quota_exhausted: "quota_exhausted",
} as const;

export const needsLook = (c: BuildChecks) => c.mentions.length > 0 && !c.accepted;
// The one rule for which builds judges may compare. Pass the current checks
// revision to also refuse results from superseded checks.
export function eligibility(build: BuildRecord, checks: BuildChecks | null, revision?: string) {
  const found: Array<EligibilityReason> = [];
  const end = ended[build.end.status];
  if (end) {
    found.push(end);
  }
  const wrong = build.roles ? build.roles.violation : wrongModel(build.model);
  if (wrong) {
    found.push(wrong);
  }
  if (build.patch.status !== "saved") {
    found.push(build.patch.status === "no_change" ? "no_change" : "patch_unavailable");
  } else if (
    !checks ||
    checks.apply === "not_checked" ||
    checks.buildCreatedAt !== build.createdAt ||
    checks.patchSha256 !== build.patch.sha256
  ) {
    found.push("not_checked");
  } else if (revision !== undefined && checks.checksRevision !== revision) {
    found.push("stale_checks");
  } else if (checks.apply === "invalid") {
    found.push("patch_invalid");
  } else {
    const essential = checks.checks.filter((c) => c.essential);
    if (essential.some((c) => c.status === "failed")) {
      found.push("essential_failed");
    }
    if (!essential.length || essential.some((c) => c.status === "did_not_run")) {
      found.push("essential_did_not_run");
    }
    if (needsLook(checks)) {
      found.push("mentions_checks");
    }
  }
  return {
    eligible: !found.length,
    reasons: found,
    flags: build.model.status === "unknown" ? (["model_unknown"] as const) : [],
  };
}
