import { Effect } from "effect";
import { executor } from "@office/core/executor/handles";
import { Package } from "@office/core/sdk";
import type definition from "./office.ts";

// The github app, offered while the office routes GitHub through Executor; office.ts refuses that route without executor.
export default Package.integration<typeof definition>()({
  setup: ctx => Effect.gen(function* () {
    if (ctx.settings.executor_app) {
      yield* executor.apps.add(ctx, { directory: "executor-app" });
    }
  }),
});
