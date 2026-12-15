import { posix } from "node:path";
import { Effect, Schema } from "effect";

export const settingsSchema = Schema.Struct({
  port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 })).annotate({ description: "Loopback port for the Executor dashboard and API" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(41_440))),
  owner_store: Schema.NonEmptyString.check(Schema.makeFilter(path => {
    const file = posix.normalize(path);
    return !posix.isAbsolute(file) && file !== "." && file !== ".." && !file.startsWith("../") && !file.endsWith("/") && !["secrets/provided", ".office", ".git"].some(dir => file === dir || file.startsWith(`${dir}/`));
  }, { message: "must be a file in the office outside secrets/provided/, .office/ and .git/" })).annotate({ description: "Office-relative SOPS file for the owner login" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed("secrets/executor-owner.enc.json"))),
  catalog_apps: Schema.Array(Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/))).check(Schema.isUnique()).annotate({
    description: "Official Executor catalog apps, by catalog ID, that office apps deploy and office up install when missing",
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
});

export type Settings = typeof settingsSchema.Type;
