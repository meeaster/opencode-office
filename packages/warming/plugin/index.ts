import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Deferred, Duration, Effect, Option, Ref, Result, Schema, Stream } from "effect";
import { Plugin } from "@opencode/plugin/effect";
import { officeRootOf, packageFolderOf, watchAppliedSettingsAs } from "@office/sdk/applied-settings";
import { makeWarming, pingText, type Message, type Settings, type WarmingEvent } from "./warming.ts";

const Timing = Schema.Struct({ interval: Schema.optionalKey(Schema.String), window: Schema.optionalKey(Schema.String) });

const SettingsSchema = Schema.Struct({ interval: Schema.String, window: Schema.String, models: Schema.Record(Schema.String, Timing) });

const format = (millis: number) => Duration.format(Duration.millis(millis));

function describe(event: WarmingEvent): string {
  switch (event.type) {
    case "arm": return `warming: armed ${event.sessionID} on ${event.model}, ping in ${format(event.interval)}`;
    case "ping": return `warming: pinging ${event.sessionID}`;
    case "pinged": return event.tokens
      ? `warming: ping on ${event.sessionID} read ${event.tokens.cache.read} cached tokens, wrote ${event.tokens.cache.write}, input ${event.tokens.input}`
      : `warming: ping on ${event.sessionID} finished without token counts`;
    case "ping-failed": return `warming: ping on ${event.sessionID} failed: ${String(event.error)}`;
    case "stop": return `warming: stopped ${event.sessionID}: ${event.reason}`;
  }
}

export default Plugin.define({
  id: "warming",
  effect: ctx => Effect.gen(function* () {
    const root = yield* Effect.orDie(packageFolderOf(dirname(fileURLToPath(import.meta.url)), "warming"));
    const office = yield* Effect.orDie(officeRootOf(root));
    // Until a sync applies the package's settings, nothing is warmed.
    const settings = yield* Ref.make(Option.none<Settings>());
    const read = yield* Deferred.make<void>();

    yield* watchAppliedSettingsAs(office, "warming", SettingsSchema).pipe(
      Stream.runForEach(result => Result.match(result, {
        onFailure: error => Effect.logError(`warming: cannot read the applied settings: ${error.message}`),
        onSuccess: next => Ref.set(settings, Option.some(next)).pipe(Effect.andThen(Effect.logInfo(`warming: settings ${JSON.stringify(next)}`))),
      }).pipe(Effect.andThen(Deferred.succeed(read, undefined)))),
      Effect.catch(error => Effect.logError(`warming: stopped following the applied settings: ${error.message}`)),
      Effect.ensuring(Deferred.succeed(read, undefined)),
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* Deferred.await(read);

    const warming = yield* makeWarming({
      settings: Ref.get(settings),
      log: event => Effect.logInfo(describe(event)),
      sessions: {
        info: sessionID => ctx.session.get({ sessionID: sessionID as never }).pipe(Effect.map(session => ({ parentID: session.parentID, model: session.model, reverting: session.revert !== undefined, archived: session.time.archived !== undefined }))),
        // SAFETY: Stored messages carry more fields; warming reads type, model and tokens.
        messages: sessionID => ctx.session.context({ sessionID: sessionID as never }).pipe(Effect.map(messages => messages as unknown as ReadonlyArray<Message>)),
        ping: sessionID => ctx.session.synthetic({ sessionID: sessionID as never, text: pingText, description: "Cache keep-alive", metadata: { warming: true }, resume: true }).pipe(Effect.asVoid),
      },
    });

    yield* ctx.session.hook("experimental.idle", ({ sessionID }) => warming.idle(sessionID));
    yield* ctx.session.hook("prompt", ({ sessionID }) => warming.prompt(sessionID));
    // Input admitted during the idle hook continues the same execution without a new execution.started.
    yield* ctx.session.hook("context", ({ sessionID }) => warming.started(sessionID));

    yield* ctx.event.subscribe({ types: ["session.execution.started", "session.execution.failed", "session.execution.interrupted", "session.model.selected", "session.revert.staged", "session.archived", "session.deleted"] }).pipe(
      Stream.runForEach(event => {
        switch (event.type) {
          case "session.execution.started":
          case "session.model.selected":
          // A ping admitted while a revert is staged would wait in the queue until the revert clears.
          case "session.revert.staged": return warming.started(event.data.sessionID);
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
