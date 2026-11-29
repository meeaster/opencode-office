import { Effect } from "effect";
import { opencode } from "@office/opencode";
import { Package } from "@office/sdk";
import { seeds } from "@office/seeds";

export default Package.define({
  setup: ctx => Effect.gen(function* () {
    yield* opencode.plugins.add(ctx, { directory: "plugin" });
    yield* seeds.add(ctx, { destination: "knowledge", source: "seed/knowledge" });
  }),
});
