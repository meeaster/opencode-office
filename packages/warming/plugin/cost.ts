// What warming's pings cost and what they saved. Prices are USD per million tokens, in OpenCode's shape (Model.Info.cost):
// a base price and optional ones that apply above a context size. Copied from the office's projects package, which
// warming, built in to opencode-office, can't import.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Effect } from "effect";

export interface Price {
  readonly tier?: { readonly type: "context"; readonly size: number };
  readonly input: number;
  readonly output: number;
  readonly cache: { readonly read: number; readonly write: number };
}

export interface Usage {
  readonly input: number;
  readonly output?: number;
  readonly reasoning?: number;
  readonly cache: { readonly read: number; readonly write: number };
}

export interface ModelRef {
  readonly providerID: string;
  readonly id: string;
}

/** The price that applies to a request with this usage: OpenCode's own choice of tier. */
function priceAt(prices: ReadonlyArray<Price>, usage: Usage): Price | undefined {
  const context = usage.input + usage.cache.read + usage.cache.write;
  const tier = prices.filter(price => price.tier !== undefined && context > price.tier.size).toSorted((a, b) => (b.tier?.size ?? 0) - (a.tier?.size ?? 0))[0];

  return tier ?? prices.find(price => price.tier === undefined);
}

/** A request's cost from its tokens, as OpenCode calculates it when the endpoint reports none. */
export function estimate(prices: ReadonlyArray<Price>, usage: Usage): number {
  const price = priceAt(prices, usage);

  if (price === undefined) {
    return 0;
  }

  return (usage.input * price.input + ((usage.output ?? 0) + (usage.reasoning ?? 0)) * price.output + usage.cache.read * price.cache.read + usage.cache.write * price.cache.write) / 1_000_000;
}

/** What the request would have paid more had its cache reads been written instead: the rebuild warming avoided. */
export function rebuildAvoided(prices: ReadonlyArray<Price>, usage: Usage): number {
  const price = priceAt(prices, usage);

  return price === undefined ? 0 : (usage.cache.read * Math.max(0, price.cache.write - price.cache.read)) / 1_000_000;
}

/**
 * claude-agent runs Claude Code, which records the alias it was given rather than the model it resolved to; its
 * models carry no prices. When Claude Code moves an alias, this goes stale.
 */
const claudeAliases: ReadonlyMap<string, string> = new Map([
  ["opus", "anthropic/claude-opus-5-5"],
  ["fable", "anthropic/claude-fable-5-2"],
  ["sonnet", "anthropic/claude-sonnet-5-5"],
  ["haiku", "anthropic/claude-haiku-5-5"],
]);

/** The models.dev key a session's model is priced as. */
export function priceKey(model: ModelRef): string {
  if (model.providerID === "claude-agent") {
    return claudeAliases.get(model.id) ?? `anthropic/${model.id}`;
  }

  return `${model.providerID}/${model.id}`;
}

const isRecord = (value: unknown): value is { readonly [key: string]: unknown } => typeof value === "object" && value !== null && !Array.isArray(value);

const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);

function priceOf(entry: { readonly [key: string]: unknown }, tier?: Price["tier"]): Price | undefined {
  const input = num(entry.input);
  const output = num(entry.output);

  if (input === undefined || output === undefined) {
    return undefined;
  }

  // A model without cache prices pays the input price, as the projects package counts it.
  return { ...(tier ? { tier } : {}), input, output, cache: { read: num(entry.cache_read) ?? input, write: num(entry.cache_write) ?? input } };
}

/** models.dev's api.json as prices by `provider/model`; models without a cost are left out. */
export function modelsDevPrices(json: string): ReadonlyMap<string, ReadonlyArray<Price>> {
  const parsed: unknown = JSON.parse(json);
  const prices = new Map<string, ReadonlyArray<Price>>();

  if (!isRecord(parsed)) {
    return prices;
  }
  for (const [provider, entry] of Object.entries(parsed)) {
    if (!isRecord(entry) || !isRecord(entry.models)) {
      continue;
    }
    for (const [id, model] of Object.entries(entry.models)) {
      if (!isRecord(model) || !isRecord(model.cost)) {
        continue;
      }
      const base = priceOf(model.cost);

      if (base === undefined) {
        continue;
      }
      const tiers = (Array.isArray(model.cost.tiers) ? model.cost.tiers : []).flatMap(tier => {
        if (!isRecord(tier) || !isRecord(tier.tier) || tier.tier.type !== "context" || num(tier.tier.size) === undefined) {
          return [];
        }
        const price = priceOf(tier, { type: "context", size: tier.tier.size as number });

        return price ? [price] : [];
      });

      prices.set(`${provider}/${id}`, [base, ...tiers]);
    }
  }

  return prices;
}

const day = 24 * 60 * 60 * 1000;

/**
 * models.dev's prices, from the copy at `file` when it is less than a day old, else fetched and saved there. A failed
 * fetch falls back to the stale copy, and with none to no prices.
 */
export async function loadModelsDev(file: string, fetchApi: () => Promise<string>, now = Date.now()): Promise<ReadonlyMap<string, ReadonlyArray<Price>>> {
  const saved = existsSync(file) ? statSync(file).mtimeMs : undefined;
  const fromDisk = () => {
    try {
      return modelsDevPrices(readFileSync(file, "utf8"));
    } catch {
      return undefined;
    }
  };

  if (saved !== undefined && now - saved < day) {
    const cached = fromDisk();

    if (cached !== undefined) {
      return cached;
    }
  }
  try {
    const api = await fetchApi();
    const prices = modelsDevPrices(api);

    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, api);

    return prices;
  } catch (error) {
    const stale = saved === undefined ? undefined : fromDisk();

    if (stale !== undefined) {
      return stale;
    }
    throw error;
  }
}

/** A model as a provider lists it, with the prices it charges, if any. */
export interface ListedModel extends ModelRef {
  readonly cost: ReadonlyArray<Price>;
}

/**
 * A model's prices: its provider's own (Bedrock and Vertex list them), else models.dev's for it, where `claude-agent`
 * models are priced as Anthropic's. Undefined when neither knows the model.
 */
export const pricesFor = <E1, E2>(model: ModelRef, listed: Effect.Effect<ReadonlyArray<ListedModel>, E1>, modelsDev: Effect.Effect<ReadonlyMap<string, ReadonlyArray<Price>>, E2>) => Effect.gen(function* () {
  const own = (yield* listed).find(info => info.providerID === model.providerID && info.id === model.id)?.cost ?? [];

  // OpenCode stores a cache price the provider doesn't list as 0; it counts as the input price, as models.dev's does.
  if (own.some(price => price.input > 0 || price.output > 0)) {
    return own.map(price => ({ ...price, cache: { read: price.cache.read || price.input, write: price.cache.write || price.input } }));
  }

  return (yield* modelsDev).get(priceKey(model));
});

/** An idle gap with pings in it, from the last request before it until the owner's next prompt. */
export interface Gap {
  /** When the last request before the gap started, epoch milliseconds: its cache lives from then. */
  readonly start: number;
  readonly pings: number;
  readonly spent: number;
}

/**
 * Warming's record in a session's metadata: the owner's switch and what its pings cost and saved. A fork copies its
 * parent's metadata, so the totals name the session they belong to.
 */
export interface Ledger {
  readonly off: boolean;
  readonly pings: number;
  readonly spent: number;
  readonly net: number;
  readonly gap?: Gap;
}

export interface Totals {
  readonly pings: number;
  readonly spent: number;
  readonly net: number;
}

export const noTotals: Totals = { pings: 0, spent: 0, net: 0 };

const count = (value: unknown) => num(value) ?? 0;

/** Totals as stored, with what's missing or malformed counted as zero. */
export const totalsOf = (value: unknown): Totals => (isRecord(value) ? { pings: count(value.pings), spent: count(value.spent), net: count(value.net) } : noTotals);

/** Warming's ledger in this session's metadata; totals another session wrote, as in a fork, count as none. */
export function ledgerOf(metadata: unknown, sessionID: string): Ledger {
  const warming = isRecord(metadata) && isRecord(metadata.warming) ? metadata.warming : {};
  const off = warming.off === true;

  if (warming.session !== undefined && warming.session !== sessionID) {
    return { off, ...noTotals };
  }
  const gap = isRecord(warming.gap) && num(warming.gap.start) !== undefined ? { start: warming.gap.start as number, pings: count(warming.gap.pings), spent: count(warming.gap.spent) } : undefined;

  return { off, ...totalsOf(warming), ...(gap ? { gap } : {}) };
}

/** The session's metadata with warming's ledger changed by `change`, keeping every other key: an update replaces the whole object. */
export function withLedger(metadata: unknown, sessionID: string, change: (ledger: Ledger) => Ledger): { readonly [key: string]: unknown } {
  const base = isRecord(metadata) ? metadata : {};
  const warming = isRecord(base.warming) ? base.warming : {};
  const { gap, ...next } = change(ledgerOf(base, sessionID));
  const { gap: _dropped, ...kept } = warming;

  return { ...base, warming: { ...kept, ...next, session: sessionID, ...(gap ? { gap } : {}) } };
}
