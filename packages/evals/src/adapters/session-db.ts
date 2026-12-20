import { Database } from "bun:sqlite";
import { object } from "../core/parse.ts";
import { pricingContext } from "./pricing.ts";
import { summarizeSessionTree } from "../core/metrics.ts";
import type { Pricing, UsageRow } from "../core/metrics.ts";

function numeric(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
function usage(session: string, data: string, toolCalls: number, errors: number): UsageRow {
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
  busy: number | null;
  idle: number | null;
  boundary: string | null;
  id: string | null;
  type: string | null;
  data: string | null;
  toolCalls: number;
  errors: number;
  tool: string | null;
};
function read(path: string, session: string) {
  const db = new Database(path, { readonly: true });
  try {
    db.exec("PRAGMA busy_timeout=20");
    const has = (table: string, col: string) =>
      db
        .query<{ name: string }, []>(`pragma table_info(${table})`)
        .all()
        .some((r) => r.name === col);
    const state = has("session_v2", "time_busy")
      ? "s.time_busy busy,s.time_idle idle,json_extract(s.revert,'$.messageID') boundary"
      : "NULL busy,NULL idle,NULL boundary";
    const order = has("session_message", "seq") ? "m.seq" : "m.rowid";
    return db
      .query<Row, [string]>(`WITH RECURSIVE tree(id) AS (
 SELECT id FROM session_v2 WHERE id=?
 UNION SELECT s.id FROM session_v2 s JOIN tree ON s.parent_id=tree.id)
 SELECT s.id session,s.parent_id parent,${state},m.id,m.type,m.data,
 (SELECT count(*) FROM session_part p WHERE p.message_id=m.id AND p.type='tool' AND json_extract(p.data,'$.state.status') IN ('completed','error')) toolCalls,
 (SELECT count(*) FROM session_part p WHERE p.message_id=m.id AND p.type='tool' AND json_extract(p.data,'$.state.status')='error') errors,
 (SELECT json_extract(p.data,'$.tool') FROM session_part p WHERE p.message_id=m.id AND p.type='tool' AND json_extract(p.data,'$.state.status')='running' LIMIT 1) tool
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
    : pricingContext();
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
    let latest: UsageRow | undefined,
      tool: string | null = null,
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
      const row = usage(sid, r.data, r.toolCalls, r.errors);
      items.push(row);
      if (!after && row.tokens) {
        latest = row;
      }
      if (r.tool && /^[\w.:-]{1,128}$/.test(r.tool)) {
        tool = r.tool;
      }
    }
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
export type Snapshot = NonNullable<ReturnType<typeof snapshot>>;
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
