import { Effect } from "effect";
import { executor } from "@office/core/executor/handles";
import { Package } from "@office/core/sdk";
import type definition from "./office.ts";

export default Package.integration<typeof definition>()({
  setup: ctx => Effect.gen(function* () {
    if (ctx.settings.executor_app) {
      yield* executor.apps.add(ctx, { directory: "executor-app" });
    }
  }),
});
