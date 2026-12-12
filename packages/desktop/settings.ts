import { Effect, Schema } from "effect";

export const Port = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 }));

export const Settings = Schema.Struct({
  port: Port.annotate({ description: "Loopback port for the Office Desktop API" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(47_831))),
  runeSource: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^\//)).annotate({
    description: "Absolute path to a local Rune checkout for development; otherwise the build fetches the pinned revision",
  })),
});
