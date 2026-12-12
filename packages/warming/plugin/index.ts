import { homedir } from "node:os";
import { join } from "node:path";
import { Context, Deferred, Duration, Effect, Layer, Option, Ref, Result, Schema, Stream } from "effect";
import type { Scope } from "effect";
import { PersistentPty, Plugin } from "@opencode/plugin/effect";
import type { ModelDomain } from "@opencode/plugin/effect/model";
import type { RpcHandlers, RpcRegistration } from "@opencode/plugin/effect/rpc";
import type { SessionDomain } from "@opencode/plugin/effect/session";
import type { StorageDomain } from "@opencode/plugin/effect/storage";
import { officeRootOf, packageFolderOf, watchAppliedSettingsAs } from "@office/core/sdk/applied-settings";
import { ledgerOf, loadModelsDev, pricesFor, withLedger } from "./cost.ts";
import type { Price } from "./cost.ts";
import { WarmingRpc } from "./rpc.ts";
import { pingText, Warming } from "./warming.ts";
import type { Settings, WarmingEvent } from "./warming.ts";

const Timing = Schema.Struct({ cacheTTL: Schema.optionalKey(Schema.String), window: Schema.optionalKey(Schema.String) });

const SettingsSchema = Schema.Struct({ cacheTTL: Schema.String, window: Schema.String, models: Schema.Record(Schema.String, Timing) });

// OpenCode's Session.ID, which @opencode/plugin reaches only through the schemas that use it.
const sessionIDOf = Schema.decodeEffect(PersistentPty.Info.fields.sessionID);

const format = (millis: number) => Duration.format(Duration.millis(millis));

const modelsDev = "https://models.dev/api.json";

// The machine's cache, not the office's: deleting it only costs a fetch.
const pricesFile = join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "office", "warming", "models-dev.json");

const day = 24 * 60 * 60 * 1000;

async function fetchModelsDev(): Promise<string> {
  const response = await fetch(modelsDev, { signal: AbortSignal.timeout(30_000) });

  if (!response.ok) {
    throw new Error(`${modelsDev} answered ${response.status}`);
  }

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
  }
}

type Handlers = RpcHandlers<typeof WarmingRpc>;

/** The session events warming follows. */
type Followed = "session.execution.started" | "session.execution.succeeded" | "session.execution.failed" | "session.execution.interrupted" | "session.model.selected" | "session.revert.staged" | "session.archived" | "session.deleted";

/** The host domains and methods this plugin calls: OpenCode passes the whole `Plugin.Context`, a test only these. */
export interface Host {
  readonly model: Pick<ModelDomain, "list">;
  readonly storage: Pick<StorageDomain, "get" | "set">;
  readonly session: Pick<SessionDomain, "hook" | "get" | "update" | "context" | "synthetic">;
  /** Registers the button's RPC; a handler reads only its input. */
  readonly rpc: {
    readonly register: (definition: typeof WarmingRpc, handlers: { readonly [Name in keyof Handlers]: (input: Parameters<Handlers[Name]>[0]) => ReturnType<Handlers[Name]> }) => Effect.Effect<RpcRegistration<typeof WarmingRpc>, unknown, Scope.Scope>;
  };
  readonly event: {
    readonly subscribe: (input: { readonly types: ReadonlyArray<Followed> }) => Stream.Stream<{ readonly type: Followed; readonly data: { readonly sessionID: string } }, unknown>;
  };
}

export default Plugin.define({
  id: "warming",
  effect: (ctx: Host) => Effect.gen(function* () {
    const root = yield* Effect.orDie(packageFolderOf(import.meta.dirname, "warming"));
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

    // Built in the plugin's scope, which its timers live in.
    const warming = Context.get(yield* Layer.build(Warming.layer({
      settings: Ref.get(settings),
      prices: model => pricesFor(model, ctx.model.list().pipe(Effect.map(listed => listed.data)), Effect.tryPromise(pricesFromModelsDev)),
      storage: {
        get: key => ctx.storage.get(key),
        set: (key, value) => ctx.storage.set(key, { ...value }),
      },
      log: event => Effect.logInfo(describe(event)),
      // The registration below exists before any hook or event can run.
      changed: (sessionID): Effect.Effect<void> => Effect.suspend(() => rpc.events.emit("changed", { sessionID })).pipe(Effect.catchCause(cause => Effect.logWarning("warming: cannot announce a change", cause))),
      sessions: {
        info: sessionID => sessionIDOf(sessionID).pipe(
          Effect.flatMap(id => ctx.session.get({ sessionID: id })),
          Effect.map(session => ({ parentID: session.parentID, model: session.model, reverting: session.revert !== undefined, archived: session.time.archived !== undefined, ledger: ledgerOf(session.metadata, sessionID) })),
        ),
        messages: sessionID => sessionIDOf(sessionID).pipe(Effect.flatMap(id => ctx.session.context({ sessionID: id }))),
        ping: sessionID => sessionIDOf(sessionID).pipe(Effect.flatMap(id => ctx.session.synthetic({ sessionID: id, text: pingText, description: "Cache keep-alive", metadata: { warming: true }, resume: true })), Effect.asVoid),
        // A read, then an update that replaces the whole object: a write by another plugin in between would be lost.
        record: (sessionID, change) => sessionIDOf(sessionID).pipe(
          Effect.flatMap(id => ctx.session.get({ sessionID: id }).pipe(
            Effect.flatMap(session => ctx.session.update({ sessionID: id, metadata: withLedger(session.metadata, sessionID, change) })),
          )),
        ),
      },
    })), Warming);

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
          // A ping admitted while a revert is staged would wait in the queue until the revert clears.
          case "session.model.selected":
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
