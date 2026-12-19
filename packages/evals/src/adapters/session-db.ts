import { object } from "../core/parse.ts";
import { Database } from "bun:sqlite";
import { pricingContext } from "./pricing.ts";
import { summarizeSessionTree } from "../core/metrics.ts";
import type { Pricing, UsageRow } from "../core/metrics.ts";
const sql = `WITH RECURSIVE tree(id) AS (
 SELECT id FROM session_v2 WHERE id=?
 UNION SELECT s.id FROM session_v2 s JOIN tree ON s.parent_id=tree.id
)
SELECT t.id session,m.data,
 (SELECT count(*) FROM session_part p WHERE p.message_id=m.id AND p.type='tool') toolCalls,
 (SELECT count(*) FROM session_part p WHERE p.message_id=m.id AND p.type='tool' AND json_extract(p.data,'$.state.status')='error') errors
 FROM tree t LEFT JOIN session_message m ON m.session_id=t.id AND m.type='assistant'`;
function numeric(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
export function metrics(path: string, session: string, rates?: Pricing) {
  const { pricing, subscriptions } = rates
    ? { pricing: rates, subscriptions: new Set<string>() }
    : pricingContext();
  const rows: Array<UsageRow> = [];
  try {
    const db = new Database(path, { readonly: true });
    try {
      for (const r of db
        .query<
          { session: string; data: string | null; toolCalls: number; errors: number },
          [string]
        >(sql)
        .all(session)) {
        const m = object(r.data ? JSON.parse(r.data) : {});
        const model = object(m.model ?? {});
        const t = object(m.tokens ?? {});
        const cache = object(t.cache ?? {});
        rows.push({
          session: r.session,
          toolCalls: r.toolCalls,
          errors: r.errors + Number(Boolean(m.error)),
          model:
            typeof model.providerID === "string" && typeof model.id === "string"
              ? `${model.providerID}/${model.id}${typeof model.variant === "string" ? "#" + model.variant : ""}`
              : undefined,
          cost: numeric(m.cost),
          tokens: {
            input: numeric(t.input) ?? Number.NaN,
            output: numeric(t.output) ?? Number.NaN,
            reasoning: numeric(t.reasoning) ?? Number.NaN,
            cacheRead: numeric(cache.read) ?? Number.NaN,
            cacheWrite: numeric(cache.write) ?? Number.NaN,
          },
        });
      }
    } finally {
      db.close();
    }
  } catch {
    return summarizeSessionTree([], pricing);
  }
  return summarizeSessionTree(rows, pricing, subscriptions);
}
