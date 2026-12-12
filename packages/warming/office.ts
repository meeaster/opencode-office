import { Effect, Schema } from "effect";
import { opencode } from "@office/core/opencode/handles";
import { Package } from "@office/core/sdk";
import { margin, parseDuration } from "./duration.ts";

const Duration = Schema.String.check(Schema.makeFilter(text => parseDuration(text) !== undefined || "a positive duration such as 4m30s, 30m or 1h"));

const CacheTTL = Schema.String.check(Schema.makeFilter(text => (parseDuration(text) ?? 0) > margin || "a duration longer than 30s, such as 5m or 1h"));

const Model = Schema.String.check(Schema.isPattern(/^[^/#\s]+\/[^#\s]+$/));

export default Package.define({
  setup: ctx => Effect.gen(function* () {
    yield* opencode.plugins.add(ctx, { directory: "plugin" });
    yield* opencode.panels.add(ctx, { file: "gui/dist/gui-experimental.cjs" });
  }),
  settings: Schema.Struct({
    cacheTTL: CacheTTL.annotate({ description: "How long the provider keeps the prompt cache; a ping goes out 30s before it expires, counted from the last request." }).pipe(Schema.withDecodingDefaultKey(Effect.succeed("5m"))),
    window: Duration.annotate({ description: "Stop warming a session this long after the owner's last prompt." }).pipe(Schema.withDecodingDefaultKey(Effect.succeed("30m"))),
    models: Schema.Record(Model, Schema.Struct({
      cacheTTL: Schema.optionalKey(CacheTTL),
      window: Schema.optionalKey(Duration),
    })).annotate({ description: "Models, as provider/model, whose main sessions are warmed; each can override cacheTTL and window." }).pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
  }),
});
