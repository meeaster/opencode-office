// Each statement here must fail to typecheck: test/kernel/optional-integrations-types.test.ts names the diagnostics.
import { Effect, Schema } from "effect";
import { mockExecutor } from "@office/mock-executor";
import { Package } from "@office/sdk";
import { skills } from "@office/skills";
import type definition from "../packages/chatgpt-routing/office.ts";

export default Package.integration<typeof definition>()({
  setup: ctx => Effect.gen(function* () {
    yield* mockExecutor.apps.add(ctx, { app: ctx.settings.executor.name, tools: [{ name: "gmail.search", readOnly: "yes" }] });
    yield* mockExecutor.apps.add(ctx, { app: ctx.settings.rotues.gmail, tools: [] });
    yield* skills.add(ctx, { source: "skills/review" });
    yield* mockExecutor.apps.add(ctx, { app: "doop", tools: [], namespace: "doop" });
  }),
});

export const exclusive = Package.define({
  settings: Schema.Struct({ executor: Schema.Struct({ app: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))) }).pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))) }),
  setup: ctx => Effect.gen(function* () {
    if (ctx.settings.executer.app) yield* ctx.providers.require("mock-executor", "executor.app");
  }),
});
