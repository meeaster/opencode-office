import { Effect, Schema } from "effect";

const Model = Schema.String.check(Schema.isPattern(/^[^/#\s]+\/[^#\s]+(#[^/#\s]+)?$/));

const TimeZone = Schema.String.check(Schema.makeFilter(zone => {
  if (zone === "local") {
    return true;
  }
  try {
    Intl.DateTimeFormat("en", { timeZone: zone });
    return !/^[+-]/u.test(zone);
  } catch {
    return false;
  }
}, { expected: 'an IANA time zone or "local"' }));

const Maintenance = Schema.Struct({
  enabled: Schema.Boolean.annotate({ description: "Schedule the daily knowledge review" }).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(false)),
  ),
  directories: Schema.Array(Schema.String.check(Schema.isNonEmpty(), Schema.makeFilter(path => !path.startsWith("/") && !path.split("/").includes(".."), { expected: "a directory inside the office" }))).check(Schema.isMinLength(1)).annotate({
    description: "Office-relative root conversation directories to review",
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(["."]))),
  models: Schema.optionalKey(Schema.Struct({
    coordinator: Model,
    writer: Model,
    investigator: Model,
  }).annotate({ description: "OpenCode model references for the three review roles; required when enabled" })),
  schedule: Schema.String.check(Schema.isPattern(/^(?:[01]\d|2[0-3]):[0-5]\d$/u)).annotate({
    description: "Daily start time in 24-hour HH:MM format",
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed("09:00"))),
  timezone: TimeZone.annotate({
    description: 'IANA time zone for the daily review, or "local" for the OpenCode server’s time zone',
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed("local"))),
});

export const Settings = Schema.Struct({
  maintenance: Schema.optionalKey(Maintenance),
});
export type Maintenance = typeof Maintenance.Type;
