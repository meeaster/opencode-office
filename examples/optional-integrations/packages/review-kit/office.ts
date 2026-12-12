import { Effect, Schema } from "effect";
import { Package } from "@office/core/sdk";

export default Package.define({
  settings: Schema.Struct({
    title: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("Review checklist"))),
    // No default: left out, the skill is offered exactly when the office selects skills; false turns the offer off.
    skills: Schema.optionalKey(Schema.Boolean.annotate({ description: "Offer the review-checklist skill to the skills package" })),
  }),
  // true is an explicit request: without skills selected, fail rather than leave the offer out.
  setup: ctx => Effect.gen(function* () {
    if (ctx.settings.skills === true) {
      yield* ctx.providers.require("skills", "skills: true");
    }
  }),
  commands: {
    "review-kit show": { summary: "Print the checklist title", result: ({ settings }) => Effect.succeed(settings.title) },
  },
});
