import { Database } from "bun:sqlite";
import { homedir } from "node:os";
import { join } from "node:path";
import { object } from "../core/parse.ts";
import type { Pricing } from "../core/metrics.ts";
import type { Json } from "../core/types.ts";

export const hostDb =
  process.env.OPENCODE_DB ||
  join(process.env.XDG_DATA_HOME || join(homedir(), ".local/share"), "opencode/opencode.db");
export const claudeModelsKey =
  "plugin:" +
  Buffer.from("opencode.provider.claude-agent", "utf16le").swap16().toString("hex") +
  ":models";

function rate(value: Json) {
  return typeof value === "number" && value >= 0 ? value : undefined;
}

function prices(entry: Json) {
  const data = object(entry),
    cache = object(data.cache ?? {});
  return {
    input: rate(data.input),
    output: rate(data.output),
    cacheRead: rate(cache.read),
    cacheWrite: rate(cache.write),
  };
}

// The OpenCode 2.6 models.dev cache contains API prices even when the authenticated
// provider view has removed them for a subscription.
function catalog(encoded: string, claude?: string) {
  const snapshots: unknown = JSON.parse(
    new TextDecoder().decode(Bun.gunzipSync(Buffer.from(encoded, "base64"))),
  );
  const pricing: Pricing = {};
  if (!Array.isArray(snapshots)) {
    return pricing;
  }
  for (const snapshot of snapshots) {
    const s = object(snapshot),
      provider = object(s.info).id;
    if (!Array.isArray(s.models)) {
      continue;
    }
    for (const item of s.models) {
      const { id, cost, limit } = object(item);
      const context = rate(object(limit ?? {}).context);
      pricing[`${provider}/${id}`] = { context };
      if (!Array.isArray(cost) || !cost.length) {
        continue;
      }
      const base = cost.find((c) => !object(c).tier);
      if (!base) {
        continue;
      }
      const tiers = cost
        .flatMap((c) => {
          const tier = object(object(c).tier ?? {});
          return tier.type === "context" && typeof tier.size === "number"
            ? [{ above: tier.size, rates: prices(c) }]
            : [];
        })
        .sort((a, b) => a.above - b.above);
      pricing[`${provider}/${id}`] = { ...prices(base), tiers, context };
    }
  }
  // Literal versions are priced even when the subscription's model list omits them.
  for (const [key, price] of Object.entries(pricing)) {
    if (key.startsWith("anthropic/claude-")) {
      pricing["claude-agent/" + key.slice("anthropic/".length)] = price;
    }
  }
  const aliases = claude ? object(JSON.parse(claude)).models : [];
  if (Array.isArray(aliases)) {
    for (const alias of aliases) {
      const { id, resolvedModel, contextWindow } = object(alias);
      const found = pricing[`anthropic/${resolvedModel ?? id}`];
      if (found || contextWindow) {
        pricing[`claude-agent/${id}`] = {
          ...found,
          context: rate(contextWindow) ?? found?.context,
        };
      }
    }
  }
  return pricing;
}

let cached: { digest: string; aliases?: string; pricing: Pricing } | undefined;
export function pricingContext(path = hostDb) {
  const subscriptions = new Set(
    (process.env.OFFICE_EVALS_SUBSCRIPTION_PROVIDERS ?? "")
      .split(",")
      .map((v) => v.trim())
      .filter(Boolean),
  );
  try {
    const db = new Database(path, { readonly: true });
    try {
      if (db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='credential'").get()) {
        const rows = db
          .query<{ integration_id: string }, []>(
            "SELECT integration_id FROM credential WHERE active=1 AND json_extract(value,'$.type')='oauth'",
          )
          .all();
        for (const row of rows) {
          if (row.integration_id === "openai") {
            subscriptions.add(row.integration_id);
          }
        }
      }
      const kv = db.query<{ value: string }, [string]>("SELECT value FROM kv WHERE key=?");
      const data = object(JSON.parse(kv.get("models-dev:v9:catalog")?.value ?? "{}"));
      const aliases = kv.get(claudeModelsKey)?.value;
      if (typeof data.base === "string" && typeof data.digest === "string") {
        if (!cached || cached.digest !== data.digest || cached.aliases !== aliases) {
          cached = { digest: data.digest, aliases, pricing: catalog(data.base, aliases) };
        }
        return { pricing: cached.pricing, subscriptions };
      }
    } finally {
      db.close();
    }
  } catch {
    // Missing history or a different catalog schema must never turn usage into a zero price.
  }
  return { pricing: {} as Pricing, subscriptions };
}
