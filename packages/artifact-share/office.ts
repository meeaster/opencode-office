import { Effect, Schema } from "effect";
import { opencode } from "@office/core/opencode/handles";
import { Package } from "@office/core/sdk";
import { seeds } from "@office/core/seeds/handles";

export default Package.define({
  settings: Schema.Struct({
    url: Schema.String.annotate({ description: "The Pages site's base address, such as https://<owner>.github.io/<repository>, where each artifact is <url>/<artifact>/" }),
    title: Schema.String.annotate({ description: "The site's name, shown as the index page's heading and on each rendered page's link back to it" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed("Artifacts"))),
    theme: Schema.String.annotate({ description: "The theme a reader sees until they choose another with the site's picker, by id, such as paper, dracula or github; see the package README for the list" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed("paper"))),
  }),
  setup: ctx => Effect.gen(function* () {
    yield* opencode.plugins.add(ctx, { directory: "plugin" });
    yield* seeds.add(ctx, { destination: "artifacts", source: "seed/artifacts" });
    yield* seeds.add(ctx, { destination: ".github/workflows/publish-artifacts.yml", source: "seed/.github/workflows/publish-artifacts.yml" });
  }),
});
