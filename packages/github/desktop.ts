import { Effect } from "effect";
import { desktop } from "@office/core/desktop/handles";
import { Package } from "@office/core/sdk";
import type definition from "./office.ts";
import { githubApi } from "./desktop/server/api.ts";

export default Package.integration<typeof definition>()({
  setup: ctx => Effect.gen(function* () {
    yield* desktop.pages.add(ctx, { directory: "desktop/ui" });
    yield* desktop.apis.add(ctx, { handle: githubApi(ctx.settings.jira ?? []) });
  }),
});
