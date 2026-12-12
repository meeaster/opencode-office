import { opencode } from "@office/core/opencode/handles";
import { Package, PackageError } from "@office/core/sdk";
import { Effect } from "effect";
import { seeds } from "@office/core/seeds/handles";
import { Settings } from "./settings.ts";

export default Package.define({
  settings: Settings,
  setup: ctx => Effect.gen(function* () {
    yield* opencode.plugins.add(ctx, { directory: "plugin" });
    yield* seeds.add(ctx, { destination: "knowledge", source: "seed/knowledge" });
    const review = ctx.settings.maintenance;
    if (!review?.enabled) {
      return;
    }

    if (!review.models) {
      return yield* new PackageError({ message: "knowledge: enabled maintenance requires maintenance.models.coordinator, models.writer and models.investigator" });
    }

    // The registry permits one contributor per key; fanout already enables the agent helpers.
    if (!ctx.providers.selected("fanout")) {
      yield* opencode.config.add(ctx, { key: "experimental.codemode_agents", value: true });
    }
    yield* opencode.config.add(ctx, { key: "experimental.subagent_depth", value: 2 });
  }),
});
