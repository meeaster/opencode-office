import { Effect, Option, Schema } from "effect";
import { priceAt, priceKey } from "@office/core/opencode/prices";
import type { ModelRef, Price, Usage } from "@office/core/opencode/prices";

export { estimate, loadModelsDev, modelsDevPrices } from "@office/core/opencode/prices";
export type { ModelRef, Price, Usage } from "@office/core/opencode/prices";

/** What the request would have paid more had its cache reads been written instead: the rebuild warming avoided. */
export function rebuildAvoided(prices: ReadonlyArray<Price>, usage: Usage): number {
  const price = priceAt(prices, usage);

  return price === undefined ? 0 : (usage.cache.read * Math.max(0, price.cache.write - price.cache.read)) / 1_000_000;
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

/** A count as stored, with what's missing or malformed counted as zero. */
const Count = Schema.Finite.pipe(Schema.catchDecoding(() => Effect.succeedSome(0)), Schema.withDecodingDefaultKey(Effect.succeed(0)));

const StoredTotals = Schema.Struct({ pings: Count, spent: Count, net: Count });

const StoredGap = Schema.Struct({ start: Schema.Finite, pings: Count, spent: Count });

const decodeTotals = Schema.decodeUnknownOption(StoredTotals);

const decodeWarming = Schema.decodeUnknownOption(Schema.Struct({
  warming: Schema.Struct({
    ...StoredTotals.fields,
    off: Schema.optionalKey(Schema.Unknown),
    session: Schema.optionalKey(Schema.Unknown),
    gap: Schema.optionalKey(StoredGap.pipe(Schema.catchDecoding(() => Effect.succeedNone))),
  }),
}));

const isJsonObject = (value: Schema.Json | undefined): value is Schema.JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

/** Totals as stored, with what's missing or malformed counted as zero. */
export const totalsOf = (value: unknown): Totals => Option.getOrElse(decodeTotals(value), () => noTotals);

/** Warming's ledger in this session's metadata; totals another session wrote, as in a fork, count as none. */
export function ledgerOf(metadata: unknown, sessionID: string): Ledger {
  const decoded = decodeWarming(metadata);

  if (Option.isNone(decoded)) {
    return { off: false, ...noTotals };
  }
  const { off, session, gap, pings, spent, net } = decoded.value.warming;
  const ledger = { off: off === true, pings, spent, net };

  if (session !== undefined && session !== sessionID) {
    return { ...ledger, ...noTotals };
  }

  return gap === undefined ? ledger : { ...ledger, gap };
}

/** The session's metadata with warming's ledger changed by `change`, keeping every other key: an update replaces the whole object. */
export function withLedger(metadata: Schema.JsonObject | undefined, sessionID: string, change: (ledger: Ledger) => Ledger): Schema.JsonObject {
  const base: typeof Schema.JsonObject.Type = metadata ?? {};
  const { gap, ...next } = change(ledgerOf(base, sessionID));
  const { gap: _dropped, ...kept } = isJsonObject(base.warming) ? base.warming : {};
  const warming = { ...kept, ...next, session: sessionID };

  return { ...base, warming: gap === undefined ? warming : { ...warming, gap: { start: gap.start, pings: gap.pings, spent: gap.spent } } };
}
