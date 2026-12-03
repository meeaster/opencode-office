import { Effect } from "effect";
import { opencode } from "@office/opencode";
import { Package } from "@office/sdk";
import { tools } from "@office/tools";

export default Package.define({
  setup: ctx => Effect.gen(function* () {
    yield* tools.require(ctx, { name: "npm:oxlint", minimum: "1.95.0", bin: "oxlint" });
    // Below every 7.1.0-beta.tsrsN; the preset itself asks for tsrs2 or later.
    yield* tools.require(ctx, { name: "npm:tsrs", minimum: "7.1.0-beta", bin: "tsrs-lint" });
    yield* opencode.plugins.add(ctx, { directory: "plugin" });
  }),
});
