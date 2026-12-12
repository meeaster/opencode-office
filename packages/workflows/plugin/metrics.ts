import { estimate, priceAt, priceKey } from "@office/core/opencode/prices";
import type { ModelRef, Price, Usage } from "@office/core/opencode/prices";

export type Book = { fetchedAt: string; prices: ReadonlyMap<string, ReadonlyArray<Price>> };
export type Model = ModelRef & { variant?: string };
export type Status = "running" | "completed" | "failed" | "interrupted" | "cancelled";
type Span = { start: number; end?: number; status: Status };
export type Execution = Span & {
  id: string;
  parentId: string | null;
  parentToolCallId: string | null;
  type: "coordinator" | "subagent" | "generation";
  role: string | null;
  task: string | null;
  sessionId: string | null;
};
export type Request = Span & {
  id: string;
  executionId: string;
  messageId: string | null;
  kind: "primary" | "compaction" | "generate" | "title";
  model?: Model;
  retries: number;
  finishReason: string | null;
  tokens?: Usage;
  cost?: number;
};
export type Call = Span & {
  id: string;
  name: string;
  requestId: string | null;
  executionId: string;
  outputBytes: number | null;
  errorCode: string | null;
};
type Compaction = {
  eventId: string;
  sessionId: string;
  executionId: string;
  at: string;
  reason: "auto" | "manual";
  status: "completed" | "failed";
  requestIds: Array<string>;
};

export type Revision = { gitCommit: string | null; workflowHash: string | null; configHash: string | null };
export type Run = {
  runId: string;
  workflow: string;
  revision: Revision;
  root: Execution;
  executions: Array<Execution>;
  requests: Array<Request>;
  tools: Array<Call>;
  compactions: Array<Compaction>;
  gaps: Set<string>;
};

export const iso = (at: number) => new Date(at).toISOString();

function timed<T extends Span>({ start, end, ...fields }: T) {
  return { ...fields, startedAt: iso(start), finishedAt: end === undefined ? null : iso(end), durationMs: end === undefined ? null : Math.max(0, end - start) };
}

function counts(usage: Usage) {
  return { input: usage.input, output: usage.output ?? 0, reasoning: usage.reasoning ?? 0, cacheRead: usage.cache.read, cacheWrite: usage.cache.write };
}

function rate(modelKey: string, price: Price, fetchedAt: string) {
  const contextAbove = price.tier?.size ?? 0;

  return {
    id: `${modelKey}@${contextAbove}`, modelKey, contextAbove, fetchedAt,
    usdPerMillion: { input: price.input, output: price.output, cacheRead: price.cache.read, cacheWrite: price.cache.write },
  };
}

function priced(request: Request, book: Book | undefined, rates: Map<string, ReturnType<typeof rate>>) {
  const { model, tokens, cost } = request;

  if (cost !== undefined && cost > 0) {
    return { source: "opencode", usd: cost };
  }
  const opencodeUsd = cost === 0 ? 0 : null;
  const modelKey = model && priceKey(model);
  const prices = modelKey && book?.prices.get(modelKey);

  if (modelKey && book && prices && tokens) {
    const price = priceAt(prices, tokens);

    if (price) {
      const snapshot = rate(modelKey, price, book.fetchedAt);

      rates.set(snapshot.id, snapshot);
      return { source: "models.dev", usd: estimate(prices, tokens), opencodeUsd, rateId: snapshot.id };
    }
  }

  const reason = !tokens ? "missing usage" : !modelKey ? "missing model" : !book ? "prices unavailable" : `no price for ${modelKey}`;

  return { source: "unpriced", usd: null, reason, opencodeUsd };
}

function record(request: Request, book: Book | undefined, rates: Map<string, ReturnType<typeof rate>>) {
  const { model, tokens } = request;

  return {
    ...timed(request),
    model: model ? { id: model.id, provider: model.providerID, effort: model.variant ?? null } : null,
    tokens: tokens ? counts(tokens) : null,
    cost: priced(request, book, rates),
  };
}

type Row = ReturnType<typeof record>;

function aggregate(rows: Array<Row>) {
  const tokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
  let retries = 0;
  let reported = 0;
  let estimated = 0;
  let unpricedRequests = 0;

  for (const row of rows) {
    const usage = row.tokens;

    if (usage) {
      tokens.input += usage.input;
      tokens.output += usage.output;
      tokens.reasoning += usage.reasoning;
      tokens.cacheRead += usage.cacheRead;
      tokens.cacheWrite += usage.cacheWrite;
    }
    retries += row.retries;
    if (row.cost.usd === null) {
      unpricedRequests++;
    } else if (row.cost.source === "opencode") {
      reported += row.cost.usd;
    } else {
      estimated += row.cost.usd;
    }
  }
  const coverage = !unpricedRequests ? "complete" : unpricedRequests === rows.length ? "unknown" : "partial";

  return {
    requests: rows.length, retries, tokens,
    cost: { currency: "USD", total: coverage === "unknown" ? null : reported + estimated, reported, estimated, coverage, unpricedRequests },
  };
}

function compactionCounts(events: Array<Compaction>) {
  const completed = events.filter(event => event.status === "completed");
  const automatic = completed.filter(event => event.reason === "auto").length;

  return { completed: completed.length, automatic, manual: completed.length - automatic, failed: events.length - completed.length };
}

export function snapshot(run: Run, book?: Book) {
  const { root, tools, compactions } = run;
  const rates = new Map<string, ReturnType<typeof rate>>();
  const requests = run.requests.map(row => record(row, book, rates));
  const roles = new Map(run.executions.map(item => [item.id, item.role]));
  const direct = Map.groupBy(requests, row => row.executionId);
  const events = Map.groupBy(compactions, event => event.executionId);
  const models = Map.groupBy(requests, row => JSON.stringify(row.model));
  const byRole = Map.groupBy(requests, row => roles.get(row.executionId) ?? null);
  const { start, end, status } = root;

  return {
    version: 1, runId: run.runId, workflow: run.workflow, sessionId: root.sessionId, ...timed({ start, end, status }),
    revision: run.revision, capture: { scope: "activation-to-finish", complete: run.gaps.size === 0, gaps: [...run.gaps] },
    summary: {
      ...aggregate(requests), compactions: compactionCounts(compactions),
      subagents: run.executions.filter(e => e.type === "subagent").length,
      generations: run.executions.filter(e => e.type === "generation").length,
      toolCalls: tools.length, failedToolCalls: tools.filter(t => t.status === "failed").length,
    },
    byModel: [...models.values()].map(rows => ({ model: rows[0].model, ...aggregate(rows) })),
    byRole: [...byRole].map(([role, rows]) => ({ role, ...aggregate(rows) })),
    executions: run.executions.map(item => ({
      ...timed(item), ...aggregate(direct.get(item.id) ?? []), compactions: compactionCounts(events.get(item.id) ?? []),
    })),
    requests, tools: tools.map(timed), compactions, rates: [...rates.values()],
  };
}