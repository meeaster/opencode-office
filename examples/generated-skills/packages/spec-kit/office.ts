import { Effect, Schema } from "effect";
import { Package } from "@office/sdk";
import { skills } from "@office/skills";
import { tools } from "@office/tools";

export default Package.define({
  settings: Schema.Struct({
    profile: Schema.String.annotate({ description: "The profile described in the spec-review skill" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed("default"))),
  }),
  setup: ctx => Effect.gen(function* () {
    // Until the tools package moves to Effect, tools.require records nothing from an Effect setup; its registry's add does.
    yield* tools.requirements.add(ctx, { name: "jq", minimum: "1.8.1", bin: ["jq"], postinstall: "scripts/spec-review.ts" });
    yield* tools.requirements.add(ctx, { name: "bun", minimum: "1.4.4", bin: ["bun"] });
    yield* skills.add(ctx, { folder: ".office/data/spec-kit/skills" });
  }),
});
