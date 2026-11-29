// The mirrors package's settings. Its access declaration runs before office decodes them, on
// office.yaml's settings as written, so it decodes only the fields it reads, leniently.
import { Effect, Schema } from "effect";

const Text = (description: string) => Schema.String.annotate({ description }).check(Schema.isMinLength(1));

const Mirror = Schema.Struct({
  name: Text("What sessions and sync call it"),
  description: Text("What it holds, for sessions"),
  url: Schema.optionalKey(Text("Its repository; without one it is listed only")),
  push: Schema.Boolean.annotate({ description: "Whether the office pushes to it" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
});

export const settingsSchema = Schema.Struct({
  mirrors: Schema.Array(Mirror).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
});
