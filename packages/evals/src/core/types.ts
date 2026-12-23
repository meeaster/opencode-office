export type Json = null | boolean | number | string | Array<Json> | { [key: string]: Json };
export type Id = string & { readonly __id: unique symbol };
export type Location = Id | `/${string}`;
export type Rubric = { criteria: Array<string>; notes?: string };
export type Expectation = { acceptable?: Array<{ id: Id; description: string; why: string }> } & (
  | { kind: "clean"; provisional?: boolean }
  | {
      kind: "defects";
      defects: Array<{
        id: Id;
        description: string;
        evidence?: string;
        addedAfter?: Id;
        relabeledAfter?: Id;
        evidenceKind?: Id;
        confidence?: "low" | "medium" | "high";
        reason?: string;
      }>;
    }
);
export type FalseAlarm = { severity: "important" | "nit"; text: string };
export type Findings = { acceptable?: Array<Id> } & (
  | { defects: null; falseAlarms: null; missingReason: string }
  | { defects: Array<{ id: Id; found: boolean }>; falseAlarms: Array<FalseAlarm> }
);
export type Case = {
  changeKind?: "production" | "tests" | "docs";
  size?: number;
  expect?: Expectation;
  id: Id;
  prompt: string;
  source?: string | Record<string, Json>;
  workspace: Array<{ repo: Location; ref: string }>;
  packets: Array<{ from: string; to: string; sha256?: string }>;
  checks: Array<{ id: Id; command: string; timeoutSeconds?: number }>;
  rubric?: Rubric;
  build?: BuildSpec;
};
// A case that asks for a patch, built and checked in separate containers.
export type BuildSpec = {
  image: string;
  dependencies?: { archive: string; sha256: string };
  limits: { timeoutSeconds: number; memoryMiB: number; cpus: number };
  checks: Array<{
    id: Id;
    behavior: string;
    essential: boolean;
    tests: number;
    command: string;
    timeoutSeconds: number;
  }>;
  checksSha256?: string;
};
export type Environment =
  | { kind: "personal" }
  | {
      kind: "minimal";
      skills: Array<Location>;
      instructions: Array<string>;
      mcps: Array<Id>;
      projectConfig: "inherit" | "disable";
    };
export type Judge = { id: Id; model: string; agent?: string };
export const originalOrchestration = {
  version: "orchestrator-v1",
  instruction:
    "Plan the work and brief the builder subagent. Leave all source changes to the builder. Review and test the result, and send it back to the builder if needed.",
};
export const orchestration = {
  version: "orchestrator-v2",
  instruction:
    originalOrchestration.instruction +
    " Wait for the builder to finish before running tests or changing anything through the shell.",
};
export type Variant = Judge & {
  builder?: string;
  orchestration?: typeof orchestration;
  axes?: Record<string, Id>;
  environment: Environment;
};
export type Panel = {
  id: Id;
  /** The judges asked for new votes. Work is complete when each of them has voted. */
  judges: Array<Judge>;
  /** Judges whose saved votes count too. They are never asked and never missing. */
  alsoCount?: Array<Judge>;
  processReference?: string;
};
export type RunSpec = {
  questions: Array<Id>;
  cells: Array<Cell>;
  eval: Id;
  cases: Array<Case>;
  variants: Array<Variant>;
  reps: number;
  timeout: number;
};
export type Cell = { caseId: Id; variantId: Id; rep: number };
export type Tokens = {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
};
export type ModelUsage = {
  model: string;
  billing: "subscription" | "api" | "unknown";
  tokens: Tokens;
  reportedCost: number;
  estimatedCost: number;
  /** Claude Code only: whether the record says how long its cache writes were kept. */
  cacheLifetime?: "assumed" | "recorded";
  /** The part of the estimate those cache writes make up. */
  cacheWriteUsd?: number;
};
export type SessionTreeMetrics = {
  byModel: Array<ModelUsage>;
  partialReasons: Array<string>;
  tokens: Tokens;
  reportedCost: number;
  estimatedCost: number;
  toolCalls: number;
  subagents: number;
  errors: number;
  partial: boolean;
};
export const answerStatuses = ["match", "mismatch", "mixed", "unknown"] as const;
export const answerSources = ["claude-transcript", "provider-response"] as const;
/** Which model answered, next to the one requested. */
export type Answered = {
  requested: string;
  answered: Array<{ model: string; responses: number }>;
  /** Side requests, such as titles. They never affect the status. Null when not recorded. */
  auxiliary: Array<{ model: string; purpose: string }> | null;
  status: (typeof answerStatuses)[number];
  source: (typeof answerSources)[number] | null;
};
export type Version = { models: Array<string> };
/** Never part of a prompt, a plan or a vote's identity. */
export type Answers = {
  answered?: Answered;
  /** The version that answered, set when loading a library. Never saved. */
  version?: Version;
};
type Interrupted = { metrics?: SessionTreeMetrics; sessionId?: string };
export type QuotaExhausted = Interrupted & {
  status: "quota_exhausted";
  resetsAt?: number;
  provider: string;
  model: string;
  wallMs: number;
  message: string;
};
export const failureReasons = [
  "interrupted",
  "provider_error",
  "invalid_stream",
  "missing_session",
  "process_exit",
  "runner_error",
] as const;
export type TrialOutcome =
  | QuotaExhausted
  | {
      status: "completed";
      sessionId: string;
      wallMs: number;
      outputPath: string;
      diffPath?: string;
      metrics: SessionTreeMetrics;
    }
  | (Interrupted & { status: "timed_out"; wallMs: number; partialOutputPath?: string })
  | (Interrupted & {
      status: "failed";
      wallMs: number;
      exitCode: number | null;
      reason: (typeof failureReasons)[number];
    });
export type Trial = Cell &
  Answers & {
    reviewDigest?: string;
    createdAt?: number | null;
    missingReason?: string;
    outcome: TrialOutcome;
  };
export type Check = {
  trialKey: string;
  id: Id;
  status: "passed" | "failed" | "timed_out";
  wallMs: number;
  output: string;
};
export type GradePlan = Answers & {
  draw: number;
  promptVersion: string;
  answerKeyVersion: string;
  panel: Id;
  judge: Judge;
  seed: number;
  processRef: string;
  packetDigest: string;
  unblind: Record<string, string>;
};
export type Score = Findings & { voteId: string; trialKey: string; score: number; reason: string };
export type GradeRecord = GradePlan & { createdAt?: number | null; missingReason?: string } & (
    | {
        status: "completed";
        scores: Array<Score>;
        sessionId: string | null;
        wallMs: number | null;
        metrics: SessionTreeMetrics | null;
      }
    | (QuotaExhausted & { scores: readonly [] })
  );
