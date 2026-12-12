import { Effect } from "effect";
import { opencode } from "@office/core/opencode/handles";
import { Package } from "@office/core/sdk";

export default Package.define({
  setup: ctx => Effect.gen(function* () {
    yield* opencode.plugins.add(ctx, { directory: "plugin" });
    yield* opencode.config.add(ctx, { key: "experimental.codemode_agents", value: true });
  }),
});
