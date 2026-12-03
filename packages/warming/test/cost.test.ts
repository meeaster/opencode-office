import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { estimate, ledgerOf, loadModelsDev, modelsDevPrices, pricesFor, rebuildAvoided, withLedger } from "../plugin/cost.ts";
import type { Price } from "../plugin/cost.ts";
import { formatMoney } from "../plugin/rpc.ts";

const api = JSON.stringify({
  anthropic: { models: {
    "claude-opus-5-5": { cost: { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25, tiers: [{ input: 10, output: 50, cache_read: 1, cache_write: 12.5, tier: { type: "context", size: 200_000 } }] } },
    "claude-free": { name: "no cost" },
  } },
  other: { models: { "plain": { cost: { input: 2, output: 8 } } } },
});

test("models.dev's prices are read per provider and model, with context tiers, and missing cache prices count as input", () => {
  const prices = modelsDevPrices(api);

  expect(prices.get("anthropic/claude-opus-5-5")).toEqual([
    { input: 5, output: 25, cache: { read: 0.5, write: 6.25 } },
    { tier: { type: "context", size: 200_000 }, input: 10, output: 50, cache: { read: 1, write: 12.5 } },
  ]);
  expect(prices.get("other/plain")).toEqual([{ input: 2, output: 8, cache: { read: 2, write: 2 } }]);
  expect(prices.has("anthropic/claude-free")).toBe(false);
});

test("a request's cost and the rebuild it avoided follow the tier its context reached", () => {
  const prices = modelsDevPrices(api).get("anthropic/claude-opus-5-5")!;
  const small = { input: 1000, output: 100, reasoning: 100, cache: { read: 100_000, write: 1000 } };
  const large = { ...small, cache: { read: 300_000, write: 1000 } };

  expect(estimate(prices, small)).toBeCloseTo((1000 * 5 + 200 * 25 + 100_000 * 0.5 + 1000 * 6.25) / 1e6, 12);
  expect(estimate(prices, large)).toBeCloseTo((1000 * 10 + 200 * 50 + 300_000 * 1 + 1000 * 12.5) / 1e6, 12);
  expect(rebuildAvoided(prices, small)).toBeCloseTo((100_000 * 5.75) / 1e6, 12);
  expect(rebuildAvoided(prices, large)).toBeCloseTo((300_000 * 11.5) / 1e6, 12);
  expect(estimate([], small)).toBe(0);
});

test("a model is priced by its provider's own prices, else by models.dev, with claude-agent's models as Anthropic's", async () => {
  const own: ReadonlyArray<Price> = [{ input: 3, output: 15, cache: { read: 0.3, write: 3.75 } }];
  const listed = Effect.succeed([
    { providerID: "amazon-bedrock", id: "claude-opus", cost: own },
    { providerID: "vertex", id: "no-cache-prices", cost: [{ input: 3, output: 15, cache: { read: 0, write: 0 } }] },
    { providerID: "claude-agent", id: "opus", cost: [] },
    { providerID: "free", id: "zero", cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }] },
  ]);
  let fetched = 0;
  const modelsDev = Effect.sync(() => { fetched += 1; return modelsDevPrices(api); });
  const priceOf = (providerID: string, id: string) => Effect.runPromise(pricesFor({ providerID, id }, listed, modelsDev));

  expect(await priceOf("amazon-bedrock", "claude-opus")).toEqual(own);
  // A cache price OpenCode stored as 0 counts as the input price.
  expect(await priceOf("vertex", "no-cache-prices")).toEqual([{ input: 3, output: 15, cache: { read: 3, write: 3 } }]);
  expect(fetched).toBe(0);
  expect(await priceOf("claude-agent", "opus")).toEqual(modelsDevPrices(api).get("anthropic/claude-opus-5-5"));
  expect(await priceOf("other", "plain")).toEqual(modelsDevPrices(api).get("other/plain"));
  expect(await priceOf("free", "zero")).toBeUndefined();
});

test("models.dev is fetched once a day, and a stale copy stands in when the fetch fails", async () => {
  const dir = mkdtempSync(join(tmpdir(), "warming-prices-"));
  const file = join(dir, "cache/models-dev.json");
  let fetches = 0;
  const fetchApi = async () => { fetches += 1; return api; };
  const failing = async (): Promise<string> => { throw new Error("offline"); };

  try {
    await expect(loadModelsDev(file, failing)).rejects.toThrow("offline");
    expect((await loadModelsDev(file, fetchApi)).has("other/plain")).toBe(true);
    expect((await loadModelsDev(file, failing)).has("other/plain")).toBe(true);
    expect(fetches).toBe(1);
    const old = (Date.now() - 2 * 24 * 60 * 60 * 1000) / 1000;

    utimesSync(file, old, old);
    expect((await loadModelsDev(file, failing)).has("other/plain")).toBe(true);
    writeFileSync(file, "{}");
    utimesSync(file, old, old);
    expect((await loadModelsDev(file, fetchApi)).has("other/plain")).toBe(true);
    expect(fetches).toBe(2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the ledger reads what metadata holds, and a change keeps every other key", () => {
  expect(ledgerOf(undefined, "ses_a")).toEqual({ off: false, pings: 0, spent: 0, net: 0 });
  expect(ledgerOf({ warming: { off: true, pings: "x", gap: { start: 5, pings: 1 } } }, "ses_a")).toEqual({ off: true, pings: 0, spent: 0, net: 0, gap: { start: 5, pings: 1, spent: 0 } });
  const metadata = { title: "kept", warming: { note: 1, off: true, session: "ses_a", pings: 1, spent: 0.1, net: 0, gap: { start: 5, pings: 1, spent: 0.1 } } };

  expect(withLedger(metadata, "ses_a", ({ gap: _gap, ...ledger }) => ({ ...ledger, net: -0.1 }))).toEqual({ title: "kept", warming: { note: 1, off: true, session: "ses_a", pings: 1, spent: 0.1, net: -0.1 } });
  // A fork copies its parent's metadata: it keeps the switch, and its totals start from nothing.
  expect(ledgerOf(metadata, "ses_fork")).toEqual({ off: true, pings: 0, spent: 0, net: 0 });
  expect(withLedger(metadata, "ses_fork", ledger => ({ ...ledger, pings: ledger.pings + 1 })).warming).toEqual({ note: 1, off: true, session: "ses_fork", pings: 1, spent: 0, net: 0 });
});

test("money reads in cents, signed for a net, and under a cent as <$0.01", () => {
  expect(formatMoney(0.38)).toBe("$0.38");
  expect(formatMoney(1.523, true)).toBe("+$1.52");
  expect(formatMoney(-0.2, true)).toBe("−$0.20");
  expect(formatMoney(0.004)).toBe("<$0.01");
  expect(formatMoney(0.009)).toBe("<$0.01");
  expect(formatMoney(0.01)).toBe("$0.01");
  expect(formatMoney(-0.004, true)).toBe("−<$0.01");
  expect(formatMoney(0, true)).toBe("$0.00");
});
