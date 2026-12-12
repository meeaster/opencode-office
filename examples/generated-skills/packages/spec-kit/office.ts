import { Effect, Schema } from "effect";
import { Package } from "@office/core/sdk";
import { skills } from "@office/core/skills/handles";
import { tools } from "@office/core/tools/handles";

export default Package.define({
  settings: Schema.Struct({
    profile: Schema.String.annotate({ description: "The profile described in the spec-review skill" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed("default"))),
  }),
  setup: ctx => Effect.gen(function* () {
    yield* tools.require(ctx, { name: "aqua:jqlang/jq", minimum: "1.8.1", bin: "jq", postinstall: "scripts/spec-review.ts" });
    yield* tools.require(ctx, { name: "bun", minimum: "1.4.4", bin: "bun" });
    yield* skills.add(ctx, { folder: ".office/data/spec-kit/skills" });
  }),
});
