import { Effect, Schema } from "effect";

const Age = Schema.TemplateLiteral([Schema.Number, Schema.Literals(["h", "d", "w"])]).check(Schema.isPattern(/^\d+[hdw]$/));
const Version = Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/));
const absent = Schema.optionalKey(Schema.Never);
const pinned = { pin: Version, track: absent, minimum_release_age: absent };
const tracked = { track: Schema.Literal("release"), pin: absent };
const age = Schema.optionalKey(Age);
const enabled = Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true)));
const release = Effect.succeed({ track: "release" } as const);

export const Settings = Schema.Struct({
  mise: Schema.Union([
    Schema.Struct(pinned),
    Schema.Struct({ ...tracked, minimum_release_age: age }),
  ]).pipe(Schema.withDecodingDefaultKey(release)),
  sfw: Schema.Union([
    Schema.Struct({ ...pinned, enabled }),
    Schema.Struct({ ...tracked, minimum_release_age: age, enabled }),
  ]).pipe(Schema.withDecodingDefaultKey(release)),
  executor: Schema.Union([
    Schema.Struct(pinned),
    Schema.Struct({ ...tracked, minimum_release_age: Age.pipe(Schema.withDecodingDefaultKey(Effect.succeed("7d" as const))) }),
  ]).pipe(Schema.withDecodingDefaultKey(release)),
  ages: Schema.Record(Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/)), Age)
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
});
