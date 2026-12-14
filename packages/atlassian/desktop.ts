import { Effect } from "effect";
import { desktop } from "@office/core/desktop/handles";
import { Package } from "@office/core/sdk";
import { tools } from "@office/core/tools/handles";
import { jiraApi } from "./desktop/api.ts";
import type definition from "./office.ts";

export default Package.integration<typeof definition>()({
  setup: ctx => Effect.gen(function* () {
    if (!ctx.settings.twg) {
      return;
    }
    if (!ctx.settings.enable_skills) {
      yield* tools.require(ctx, { name: "twg", minimum: "1.5.0", bin: "twg" });
    }
    yield* desktop.pages.add(ctx, { directory: "desktop/ui" });
    yield* desktop.apis.add(ctx, { handle: yield* jiraApi(ctx.settings.jira) });
  }),
});
