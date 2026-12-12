import { Effect, Schema } from "effect";
import { Package } from "@office/core/sdk";
import { directConnectors } from "./routes.ts";

const Routes = Schema.Struct({
  gmail: Schema.Literals(["off", "direct", "executor", "both"]).pipe(Schema.withDecodingDefaultKey(Effect.succeed("direct"))),
  calendar: Schema.Literals(["off", "direct"]).pipe(Schema.withDecodingDefaultKey(Effect.succeed("direct"))),
});

const Executor = Schema.Struct({
  app: Schema.Boolean.annotate({ description: "Register the chatgpt app with mock-executor, with or without tools" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  name: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("chatgpt"))),
});

export default Package.define({
  settings: Schema.Struct({
    routes: Routes.pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
    executor: Executor.pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
  }).check(Schema.makeFilter(({ routes, executor }) =>
    // Gmail through Executor needs the app: there is no fallback to the direct route.
    executor.app || (routes.gmail !== "executor" && routes.gmail !== "both") || { path: ["executor", "app"], issue: "must be true while routes.gmail is executor or both" })),
  // The app is an explicit request: without its provider, fail rather than fall back to the direct route.
  setup: ctx => Effect.gen(function* () {
    if (ctx.settings.executor.app) {
      yield* ctx.providers.require("mock-executor", "executor.app");
    }
  }),
  commands: {
    "chatgpt-routing direct": { summary: "List the connectors routed directly to the agent, as JSON", result: ({ settings }) => Effect.succeed(JSON.stringify(directConnectors(settings.routes))) },
  },
});
