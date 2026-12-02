import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Deferred, Duration, Effect, Option, Ref, Result, Schema, Stream } from "effect";
import { Plugin } from "@opencode/plugin/effect";
import { officeRootOf, packageFolderOf, watchAppliedSettingsAs } from "@office/sdk/applied-settings";
import { WarmingRpc } from "./rpc.ts";
import { isOff, makeWarming, pingText, withOff, type Message, type Settings, type WarmingEvent } from "./warming.ts";

const Timing = Schema.Struct({ cacheTTL: Schema.optionalKey(Schema.String), window: Schema.optionalKey(Schema.String) });

const SettingsSchema = Schema.Struct({ cacheTTL: Schema.String, window: Schema.String, models: Schema.Record(Schema.String, Timing) });

const format = (millis: number) => Duration.format(Duration.millis(millis));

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

    const warming = yield* makeWarming({
      settings: Ref.get(settings),
      log: event => Effect.logInfo(describe(event)),
      // The registration below exists before any hook or event can run.
      changed: (sessionID): Effect.Effect<void> => Effect.suspend(() => rpc.events.emit("changed", { sessionID })).pipe(Effect.catchCause(cause => Effect.logWarning("warming: cannot announce a change", cause))),
      sessions: {
        info: sessionID => ctx.session.get({ sessionID: sessionID as never }).pipe(Effect.map(session => ({ parentID: session.parentID, model: session.model, reverting: session.revert !== undefined, archived: session.time.archived !== undefined, off: isOff(session.metadata) }))),
        // SAFETY: Stored messages carry more fields; warming reads type, model and tokens.
        messages: sessionID => ctx.session.context({ sessionID: sessionID as never }).pipe(Effect.map(messages => messages as unknown as ReadonlyArray<Message>)),
        ping: sessionID => ctx.session.synthetic({ sessionID: sessionID as never, text: pingText, description: "Cache keep-alive", metadata: { warming: true }, resume: true }).pipe(Effect.asVoid),
        // A read, then an update that replaces the whole object: a write by another plugin in between would be lost.
        setOff: (sessionID, off) => ctx.session.get({ sessionID: sessionID as never }).pipe(
          Effect.flatMap(session => ctx.session.update({ sessionID: sessionID as never, metadata: withOff(session.metadata, off) as never })),
        ),
      },
    });

    settingsChanged = warming.settingsChanged;

    const rpc = yield* ctx.rpc.register(WarmingRpc, {
      status: ({ sessionID }) => Effect.orDie(warming.status(sessionID)),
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
