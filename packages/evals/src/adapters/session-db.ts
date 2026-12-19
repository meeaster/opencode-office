import { object } from "../core/parse.ts";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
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
function rates(): Pricing {
  const file = join(
    process.env.XDG_CACHE_HOME || join(homedir(), ".cache"),
    "opencode/models.json",
  );
  const prices: Pricing = {};
  try {
    const models = object(JSON.parse(readFileSync(file, "utf8")));
    for (const [provider, info] of Object.entries(models)) {
      for (const [name, model] of Object.entries(object(object(info).models ?? {}))) {
        const cost = object(object(model).cost ?? {});
        prices[`${provider}/${name}`] = {
          input: numeric(cost.input),
          output: numeric(cost.output),
          cacheRead: numeric(cost.cache_read),
          cacheWrite: numeric(cost.cache_write),
        };
      }
    }
  } catch {
    /* Unpriced usage is marked partial. */
  }
  return prices;
}
export function metrics(path: string, session: string, pricing: Pricing = rates()) {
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
          model: `${model.providerID}/${model.id}`,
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
  return summarizeSessionTree(rows, pricing);
}
