import type { Json } from "../core/types.ts";
import type { Footprint } from "./machine.ts";
import { Database } from "bun:sqlite";
import { list, object } from "../core/parse.ts";
import { pricingContext } from "./pricing.ts";
import { summarizeSessionTree } from "../core/metrics.ts";
import type { Pricing, UsageRow } from "../core/metrics.ts";

function numeric(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
export function usage(session: string, data: string, toolCalls: number, errors: number): UsageRow {
  const m = object(JSON.parse(data)),
    model = object(m.model ?? {}),
    t = object(m.tokens ?? {}),
    cache = object(t.cache ?? {});
  return {
    session,
    toolCalls,
    errors: errors + Number(Boolean(m.error)),
    cost: numeric(m.cost),
    model:
      typeof model.providerID === "string" && typeof model.id === "string"
        ? `${model.providerID}/${model.id}${typeof model.variant === "string" ? "#" + model.variant : ""}`
        : undefined,
    tokens: m.tokens
      ? {
          input: numeric(t.input) ?? Number.NaN,
          output: numeric(t.output) ?? Number.NaN,
          reasoning: numeric(t.reasoning) ?? Number.NaN,
          cacheRead: numeric(cache.read) ?? Number.NaN,
          cacheWrite: numeric(cache.write) ?? Number.NaN,
        }
      : undefined,
  };
}
type Row = {
  session: string;
  parent: string | null;
  created: number | null;
  busy: number | null;
  idle: number | null;
  boundary: string | null;
  id: string | null;
  type: string | null;
  data: string | null;
  tools: string;
};
export function toolEntry(value: unknown) {
  const row = object(value);
  const name = typeof row.name === "string" && /^[\w.:-]{1,128}$/.test(row.name) ? row.name : null;
  const status =
    typeof row.status === "string" &&
    ["pending", "running", "completed", "error"].includes(row.status)
      ? row.status
      : null;
  const startedAt = numeric(row.startedAt) ?? null;
  const endedAt = numeric(row.endedAt) ?? null;
  return {
    name,
    status,
    startedAt,
    endedAt,
    durationMs:
      startedAt !== null && endedAt !== null && endedAt >= startedAt ? endedAt - startedAt : null,
    error: status === "error",
  };
}
function read(path: string, session: string) {
  const db = new Database(path, { readonly: true });
  try {
    db.exec("PRAGMA busy_timeout=20");
    const has = (table: string, col: string) =>
      db
        .query<{ name: string }, []>(`pragma table_info(${table})`)
        .all()
        .some((r) => r.name === col);
    const created = has("session_v2", "time_created") ? "s.time_created" : "NULL";
    const state = has("session_v2", "time_busy")
      ? "s.time_busy busy,s.time_idle idle,json_extract(s.revert,'$.messageID') boundary"
      : "NULL busy,NULL idle,NULL boundary";
    const partOrder = has("session_part", "ordinal") ? "p.ordinal" : "p.rowid";
    const order = has("session_message", "seq") ? "m.seq" : "m.rowid";
    return db
      .query<Row, [string]>(`WITH RECURSIVE tree(id) AS (
 SELECT id FROM session_v2 WHERE id=?
 UNION SELECT s.id FROM session_v2 s JOIN tree ON s.parent_id=tree.id)
 SELECT s.id session,s.parent_id parent,${created} created,${state},m.id,m.type,m.data,
 (SELECT json_group_array(json_object(
 'name',json_extract(p.data,'$.name'),
 'status',json_extract(p.data,'$.state.status'),
 'startedAt',coalesce(json_extract(p.data,'$.time.ran'),json_extract(p.data,'$.time.created')),
 'endedAt',json_extract(p.data,'$.time.completed')) ORDER BY ${partOrder})
 FROM session_part p WHERE p.message_id=m.id AND p.type='tool') tools
 FROM tree JOIN session_v2 s ON s.id=tree.id LEFT JOIN session_message m ON m.session_id=s.id ORDER BY s.id,${order}`)
      .all(session);
  } finally {
    db.close();
  }
}
export function snapshot(...args: Parameters<typeof readSnapshot>) {
  try {
    return readSnapshot(...args);
  } catch {
    return undefined;
  }
}
// A burst of WAL polls shares one host catalog and subscription lookup.
let pricingSample: { at: number; value: ReturnType<typeof pricingContext> } | undefined;
function sampledPricing() {
  const now = Date.now();
  if (!pricingSample || now - pricingSample.at >= 1500) {
    pricingSample = { at: now, value: pricingContext() };
  }
  return pricingSample.value;
}
function readSnapshot(
  path: string,
  session: string,
  status: string,
  steps: number,
  rates?: Pricing,
  custom?: { model: string; limit: number },
) {
  const { pricing, subscriptions } = rates
    ? { pricing: rates, subscriptions: new Set<string>() }
    : sampledPricing();
  const all: Array<UsageRow> = [];
  const rows = read(path, session);
  if (!rows.length) {
    return undefined;
  }
  const sessions = [...Map.groupBy(rows, (r) => r.session)].map(([sid, records]) => {
    const first = records[0],
      root = sid === session;
    const active = first.busy === null ? null : first.idle === null || first.busy > first.idle;
    const state = root ? status : active === null ? null : active ? "running" : "idle";
    const items: Array<UsageRow> = [];
    const tools: Array<ReturnType<typeof toolEntry>> = [];
    let latest: UsageRow | undefined,
      after = !!first.boundary && !records.some((r) => r.id === first.boundary);
    for (const r of records) {
      if (r.boundary && r.id === r.boundary) {
        after = true;
      }
      if (
        !after &&
        r.type === "compaction" &&
        object(JSON.parse(r.data ?? "{}")).status === "completed"
      ) {
        latest = undefined;
      }
      if (r.type !== "assistant" || !r.data) {
        continue;
      }
      const calls = list(JSON.parse(r.tools), toolEntry);
      tools.push(...calls);
      const row = usage(
        sid,
        r.data,
        calls.filter((c) => c.status === "completed" || c.error).length,
        calls.filter((c) => c.error).length,
      );
      items.push(row);
      if (!after && row.tokens) {
        latest = row;
      }
    }
    tools.sort((a, b) => (a.startedAt ?? Infinity) - (b.startedAt ?? Infinity));
    const tool = tools.findLast((t) => t.status === "running")?.name ?? null;
    if (!items.length) {
      items.push({ session: sid, toolCalls: 0, errors: 0 });
    }
    all.push(...items);
    const model = items.at(-1)?.model ?? null;
    const contextModel = latest?.model ?? null;
    const limit =
      (custom && contextModel?.split("#")[0] === custom.model ? custom.limit : undefined) ??
      pricing[contextModel?.split("#")[0] ?? ""]?.context ??
      null;
    const total = latest?.tokens
      ? Object.values(latest.tokens).reduce((a, b) => a + b, 0)
      : Number.NaN;
    const used = Number.isFinite(total) ? total : null;
    const pct = limit && used !== null ? Math.round((100 * used) / limit) : null;
    const currentTool = state === "running" ? tool : null;
    const metrics = summarizeSessionTree(items, pricing, subscriptions);
    if (root && status !== "running" && status !== "completed") {
      metrics.partial = true;
      metrics.partialReasons.push("Interrupted request");
    }
    return {
      startedAt: first.created ?? first.busy,
      endedAt: active === false ? first.idle : null,
      sessionId: sid,
      parentId: root ? null : first.parent,
      rootId: session,
      status: state,
      model,
      steps: root ? steps : items.filter((i) => i.tokens).length,
      context: {
        model: contextModel,
        used,
        limit,
        percent: pct,
        reason:
          pct !== null
            ? null
            : used === null
              ? "No completed step after compaction"
              : "Unknown model limit",
      },
      currentTool,
      tools,
      toolReason: currentTool ? null : "No running tool projected",
      statusReason: state ? null : "No busy timestamp",
      modelReason: model ? null : "No assistant model",
      metrics,
    };
  });
  const details = sessions.map((s) => {
    const children = sessions.filter((v) => v.parentId === s.sessionId);
    return {
      ...s,
      children: children.map((v) => v.sessionId),
      subagents: {
        total: children.length,
        running: children.some((v) => !v.status)
          ? null
          : children.filter((v) => v.status === "running").length,
      },
    };
  });
  return { sessions: details, metrics: summarizeSessionTree(all, pricing, subscriptions) };
}
export type Snapshot = NonNullable<ReturnType<typeof snapshot>> & {
  footprint?: Footprint;
  firstTokenAt?: number | null;
  serverId?: string;
};
export function metrics(path: string, session: string, rates?: Pricing) {
  return snapshot(path, session, "completed", 0, rates)?.metrics ?? summarizeSessionTree([], {});
}
export function isolatedRoot(path: string) {
  try {
    const db = new Database(path, { readonly: true });
    try {
      db.exec("PRAGMA busy_timeout=20");
      const roots = db
        .query<{ id: string }, []>("SELECT id FROM session_v2 WHERE parent_id IS NULL LIMIT 2")
        .all();
      return roots.length === 1 ? roots[0].id : undefined;
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}

// The event stream reports both whole-session totals and individual steps.
// Keep the projections separate: adding them would bill each step twice.
type JudgeModel = { providerID: string; id: string; variant?: string };
export function judgeUsage(sid: string, model: JudgeModel) {
  let cumulative: UsageRow | undefined;
  const steps = new Map<string, UsageRow>();
  return {
    update(
      type: "session.usage.updated" | "session.step.ended",
      tokens: Json,
      cost: Json,
      messageId?: string,
    ) {
      const row = usage(sid, JSON.stringify({ model, tokens, cost }), 0, 0);
      if (type === "session.usage.updated") {
        cumulative = row;
      } else {
        steps.set(messageId ?? String(steps.size), row);
      }
    },
    snapshot(status: string, count: number, db?: Snapshot) {
      const data =
        db ?? liveJudge(sid, model, [...steps.values()].at(-1) ?? cumulative, status, count);
      const { pricing, subscriptions } = sampledPricing();
      const candidates = [data.metrics];
      if (steps.size) {
        candidates.push(summarizeSessionTree([...steps.values()], pricing, subscriptions));
      }
      if (cumulative) {
        candidates.push(summarizeSessionTree([cumulative], pricing, subscriptions));
      }
      const total = (m: Snapshot["metrics"]) => Object.values(m.tokens).reduce((a, b) => a + b, 0);
      const latest = candidates.reduce((a, b) => {
        if (total(a) !== total(b)) {
          return total(a) > total(b) ? a : b;
        }
        if (a.partial !== b.partial) {
          return a.partial ? b : a;
        }
        return a.reportedCost >= b.reportedCost ? a : b;
      });
      const { toolCalls, errors, subagents } = data.metrics;
      data.metrics = { ...latest, toolCalls, errors, subagents };
      data.sessions[0].metrics = data.metrics;
      return data;
    },
  };
}
function liveJudge(
  sid: string,
  model: JudgeModel,
  latest: UsageRow | undefined,
  status: string,
  steps: number,
): Snapshot {
  const { pricing, subscriptions } = sampledPricing();
  const row = latest ?? usage(sid, JSON.stringify({ model }), 0, 0);
  const metrics = summarizeSessionTree([row], pricing, subscriptions);
  const used =
    row.tokens && !metrics.partial
      ? Object.values(metrics.tokens).reduce((a, b) => a + b, 0)
      : null;
  const limit = pricing[model.providerID + "/" + model.id]?.context ?? null;
  const percent = used !== null && limit ? Math.round((100 * used) / limit) : null;
  return {
    metrics,
    sessions: [
      {
        startedAt: null,
        endedAt: null,
        sessionId: sid,
        parentId: null,
        rootId: sid,
        status,
        model: row.model ?? null,
        steps,
        metrics,
        context: {
          model: row.model ?? null,
          used,
          limit,
          percent,
          reason: percent === null ? "Usage or model limit unavailable" : null,
        },
        currentTool: null,
        tools: [],
        toolReason: "Tools disabled",
        statusReason: null,
        modelReason: null,
        children: [],
        subagents: { total: 0, running: 0 },
      },
    ],
  };
}
