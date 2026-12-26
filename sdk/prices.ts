import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Option, Schema } from "effect";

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
export function priceAt(prices: ReadonlyArray<Price>, usage: Usage): Price | undefined {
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

const Cost = Schema.Struct({ input: Schema.Finite, output: Schema.Finite, cache_read: Schema.optionalKey(Schema.Finite), cache_write: Schema.optionalKey(Schema.Finite) });

const Entries = Schema.Record(Schema.String, Schema.Unknown);

const decodeEntries = Schema.decodeUnknownOption(Entries);

const decodeProvider = Schema.decodeUnknownOption(Schema.Struct({ models: Entries }));

const decodeModel = Schema.decodeUnknownOption(Schema.Struct({ cost: Cost }));

const decodeTiers = Schema.decodeUnknownOption(Schema.Struct({ cost: Schema.Struct({ tiers: Schema.Array(Schema.Unknown) }) }));

const decodeTier = Schema.decodeUnknownOption(Schema.Struct({ ...Cost.fields, tier: Schema.Struct({ type: Schema.Literal("context"), size: Schema.Finite }) }));

function priceOf(cost: typeof Cost.Type, tier?: Price["tier"]): Price {
  // A model without cache prices pays the input price, as the projects package counts it.
  const price = { input: cost.input, output: cost.output, cache: { read: cost.cache_read ?? cost.input, write: cost.cache_write ?? cost.input } };

  return tier === undefined ? price : { tier, ...price };
}

const entriesOf = <A>(decoded: Option.Option<A>, entries: (value: A) => ReadonlyArray<readonly [string, unknown]>) => Option.match(decoded, { onNone: () => [], onSome: entries });

/** models.dev's api.json as prices by `provider/model`; models without a cost are left out. */
export function modelsDevPrices(json: string): ReadonlyMap<string, ReadonlyArray<Price>> {
  const prices = new Map<string, ReadonlyArray<Price>>();

  for (const [provider, entry] of entriesOf(decodeEntries(JSON.parse(json)), Object.entries)) {
    for (const [id, model] of entriesOf(decodeProvider(entry), ({ models }) => Object.entries(models))) {
      const listed = decodeModel(model);

      if (Option.isNone(listed)) {
        continue;
      }
      const tiers = Option.match(decodeTiers(model), { onNone: () => [], onSome: ({ cost }) => cost.tiers }).flatMap(tier =>
        Option.match(decodeTier(tier), { onNone: () => [], onSome: decoded => [priceOf(decoded, decoded.tier)] }),
      );

      prices.set(`${provider}/${id}`, [priceOf(listed.value.cost), ...tiers]);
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
