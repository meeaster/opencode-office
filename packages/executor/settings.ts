import { Effect, Schema } from "effect";

export const settingsSchema = Schema.Struct({
  catalog_apps: Schema.Array(Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/))).check(Schema.isUnique()).annotate({
    description: "Official Executor catalog apps, by catalog ID, that office apps deploy and office up install when missing",
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
});
