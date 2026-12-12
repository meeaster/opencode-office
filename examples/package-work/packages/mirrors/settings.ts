import { Effect, Schema } from "effect";

const Text = (description: string) => Schema.String.annotate({ description }).check(Schema.isMinLength(1));

const Mirror = Schema.Struct({
  name: Text("What sync calls it"),
  url: Schema.optionalKey(Text("Its repository; without one sync doesn't check it")),
  push: Schema.Boolean.annotate({ description: "Whether the office pushes to it" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
});

export const settingsSchema = Schema.Struct({
  mirrors: Schema.Array(Mirror).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
});
