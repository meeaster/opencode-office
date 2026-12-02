import { Effect, Schema } from "effect";
import { opencode } from "@office/opencode";
import { Package } from "@office/sdk";
import { parseDuration } from "./duration.ts";

const Duration = Schema.String.check(Schema.makeFilter(text => parseDuration(text) !== undefined || "a positive duration such as 4m30s, 30m or 1h"));

const Model = Schema.String.check(Schema.isPattern(/^[^/#\s]+\/[^#\s]+$/));

export default Package.define({
  setup: ctx => Effect.gen(function* () {
    yield* opencode.plugins.add(ctx, { directory: "plugin" });
    yield* opencode.panels.add(ctx, { file: "gui/dist/gui-experimental.cjs" });
  }),
  settings: Schema.Struct({
    interval: Duration.annotate({ description: "Time from a session going idle to its keep-alive ping." }).pipe(Schema.withDecodingDefaultKey(Effect.succeed("4m30s"))),
    window: Duration.annotate({ description: "Stop warming a session this long after the owner's last prompt." }).pipe(Schema.withDecodingDefaultKey(Effect.succeed("30m"))),
    models: Schema.Record(Model, Schema.Struct({
      interval: Schema.optionalKey(Duration),
      window: Schema.optionalKey(Duration),
    })).annotate({ description: "Models, as provider/model, whose main sessions are warmed; each can override interval and window." }).pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
  }),
});
