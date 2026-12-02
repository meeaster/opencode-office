import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Deferred, Duration, Effect, Option, Ref, Result, Schema, Stream } from "effect";
import { Plugin } from "@opencode/plugin/effect";
import { officeRootOf, packageFolderOf, watchAppliedSettingsAs } from "@office/sdk/applied-settings";
import { ledgerOf, type ListedModel, loadModelsDev, type Price, pricesFor, withLedger } from "./cost.ts";
import { WarmingRpc } from "./rpc.ts";
import { makeWarming, pingText, type Message, type Settings, type WarmingEvent } from "./warming.ts";

const Timing = Schema.Struct({ cacheTTL: Schema.optionalKey(Schema.String), window: Schema.optionalKey(Schema.String) });

const SettingsSchema = Schema.Struct({ cacheTTL: Schema.String, window: Schema.String, models: Schema.Record(Schema.String, Timing) });

const format = (millis: number) => Duration.format(Duration.millis(millis));

// Logs keep fractions of a cent, so a ping's cost can be checked by hand.
const usd = (amount: number) => `${amount < 0 ? "-" : ""}$${Math.abs(amount).toFixed(6)}`;

const modelsDev = "https://models.dev/api.json";

// The machine's cache, not the office's: deleting it only costs a fetch.
const pricesFile = join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "office", "warming", "models-dev.json");

const day = 24 * 60 * 60 * 1000;

async function fetchModelsDev(): Promise<string> {
  const response = await fetch(modelsDev, { signal: AbortSignal.timeout(30_000) });

  if (!response.ok) throw new Error(`${modelsDev} answered ${response.status}`);

  return response.text();
}

/** models.dev's prices, loaded at most once a day per plugin instance. */
function modelsDevPrices(): () => Promise<ReadonlyMap<string, ReadonlyArray<Price>>> {
  let loaded: { readonly at: number; readonly prices: Promise<ReadonlyMap<string, ReadonlyArray<Price>>> } | undefined;

  return () => {
    if (loaded === undefined || Date.now() - loaded.at > day) {
      const prices = loadModelsDev(pricesFile, fetchModelsDev);

      loaded = { at: Date.now(), prices };
      prices.catch(() => { loaded = undefined; });
    }

    return loaded.prices;
  };
}

function describe(event: WarmingEvent): string {
  switch (event.type) {
    case "arm": return `warming: armed ${event.sessionID} on ${event.model}, ping in ${format(event.delay)}, ${format(event.interval)} after the last request`;
    case "expired": return `warming: not armed ${event.sessionID}: the turn ended more than ${format(event.interval)} after its last request, past the ping`;
    case "ping": return `warming: pinging ${event.sessionID}`;
    case "pinged": return event.tokens
      ? `warming: ping on ${event.sessionID} read ${event.tokens.cache.read} cached tokens, wrote ${event.tokens.cache.write}, input ${event.tokens.input}`
      : `warming: ping on ${event.sessionID} finished without token counts`;
    case "ping-failed": return `warming: ping on ${event.sessionID} failed: ${String(event.error)}`;
    case "stop": return `warming: stopped ${event.sessionID}: ${event.reason}`;
    case "set": return `warming: turned ${event.on ? "on" : "off"} for ${event.sessionID}${event.cancelled ? ", cancelled the pending ping" : ""}`;
    case "spent": return `warming: ping on ${event.sessionID} cost ${usd(event.spent)}`;
    case "settled": return `warming: settled ${event.sessionID}'s idle gap: ${event.pings} pings spent ${usd(event.spent)}, rebuild avoided ${usd(event.avoided)}, net ${usd(event.net)}`;
    case "unpriced": return `warming: no prices for ${event.model}, so a ping on ${event.sessionID} counts as free`;
  }
}

export default Plugin.define({
  id: "warming",
  effect: ctx => Effect.gen(function* () {
    const root = yield* Effect.orDie(packageFolderOf(dirname(fileURLToPath(import.meta.url)), "warming"));
    const office = yield* Effect.orDie(officeRootOf(root));
    // Until a sync applies the package's settings, nothing is warmed.
    const settings = yield* Ref.make(Option.none<Settings>());
    // The button reads coverage and timing from the settings: once warming exists, a sync announces them again.
    let settingsChanged: Effect.Effect<void> = Effect.void;
    const read = yield* Deferred.make<void>();

    yield* watchAppliedSettingsAs(office, "warming", SettingsSchema).pipe(
      Stream.runForEach(result => Result.match(result, {
        onFailure: error => Effect.logError(`warming: cannot read the applied settings: ${error.message}`),
        onSuccess: next => Ref.set(settings, Option.some(next)).pipe(Effect.andThen(Effect.logInfo(`warming: settings ${JSON.stringify(next)}`)), Effect.andThen(Effect.suspend(() => settingsChanged))),
      }).pipe(Effect.andThen(Deferred.succeed(read, undefined)))),
      Effect.catch(error => Effect.logError(`warming: stopped following the applied settings: ${error.message}`)),
      Effect.ensuring(Deferred.succeed(read, undefined)),
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* Deferred.await(read);

    const pricesFromModelsDev = modelsDevPrices();

    const warming = yield* makeWarming({
      settings: Ref.get(settings),
      // SAFETY: Model.Info's cost has the shape of Price, with branded numbers.
      prices: model => pricesFor(model, ctx.model.list().pipe(Effect.map(listed => listed.data as unknown as ReadonlyArray<ListedModel>)), Effect.tryPromise(pricesFromModelsDev)),
      storage: {
        get: key => ctx.storage.get(key),
        set: (key, value) => ctx.storage.set(key, { ...value }),
      },
      log: event => Effect.logInfo(describe(event)),
      // The registration below exists before any hook or event can run.
      changed: (sessionID): Effect.Effect<void> => Effect.suspend(() => rpc.events.emit("changed", { sessionID })).pipe(Effect.catchCause(cause => Effect.logWarning("warming: cannot announce a change", cause))),
      sessions: {
        info: sessionID => ctx.session.get({ sessionID: sessionID as never }).pipe(Effect.map(session => ({ parentID: session.parentID, model: session.model, reverting: session.revert !== undefined, archived: session.time.archived !== undefined, ledger: ledgerOf(session.metadata) }))),
        // SAFETY: Stored messages carry more fields; warming reads type, model, time, tokens, cost and metadata.
        messages: sessionID => ctx.session.context({ sessionID: sessionID as never }).pipe(Effect.map(messages => messages as unknown as ReadonlyArray<Message>)),
        ping: sessionID => ctx.session.synthetic({ sessionID: sessionID as never, text: pingText, description: "Cache keep-alive", metadata: { warming: true }, resume: true }).pipe(Effect.asVoid),
        // A read, then an update that replaces the whole object: a write by another plugin in between would be lost.
        record: (sessionID, change) => ctx.session.get({ sessionID: sessionID as never }).pipe(
          Effect.flatMap(session => ctx.session.update({ sessionID: sessionID as never, metadata: withLedger(session.metadata, change) as never })),
        ),
      },
    });

    settingsChanged = warming.settingsChanged;

    const rpc = yield* ctx.rpc.register(WarmingRpc, {
      status: ({ sessionID, model }) => Effect.orDie(warming.status(sessionID, model)),
      set: ({ sessionID, on }) => Effect.orDie(warming.set(sessionID, on).pipe(Effect.andThen(warming.status(sessionID)))),
    }).pipe(Effect.orDie);

    yield* ctx.session.hook("experimental.idle", ({ sessionID }) => warming.idle(sessionID));
    yield* ctx.session.hook("prompt", ({ sessionID }) => warming.prompt(sessionID));
    // Input admitted during the idle hook continues the same execution without a new execution.started.
    yield* ctx.session.hook("context", ({ sessionID }) => warming.started(sessionID));

    yield* ctx.event.subscribe({ types: ["session.execution.started", "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted", "session.model.selected", "session.revert.staged", "session.archived", "session.deleted"] }).pipe(
      Stream.runForEach(event => {
        switch (event.type) {
          case "session.execution.started": return warming.started(event.data.sessionID);
          case "session.execution.succeeded": return warming.succeeded(event.data.sessionID);
          case "session.model.selected":
          // A ping admitted while a revert is staged would wait in the queue until the revert clears.
          case "session.revert.staged": return warming.cancel(event.data.sessionID);
          case "session.execution.failed":
          case "session.execution.interrupted": return warming.ended(event.data.sessionID);
          case "session.archived": return warming.archived(event.data.sessionID);
          case "session.deleted": return warming.deleted(event.data.sessionID);
        }
      }),
      Effect.catchCause(cause => Effect.logError("warming: stopped following session events", cause)),
      Effect.forkScoped({ startImmediately: true }),
    );
  }),
});
