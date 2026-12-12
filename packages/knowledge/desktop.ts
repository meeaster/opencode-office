import { Effect } from "effect";
import { desktop } from "@office/core/desktop/handles";
import { Package } from "@office/core/sdk";
import type definition from "./office.ts";
import { knowledgeApi } from "./desktop/server/api.ts";
import { events } from "./desktop/server/events.ts";

export default Package.integration<typeof definition>()({
  setup: ctx => Effect.gen(function* () {
    yield* desktop.pages.add(ctx, { directory: "desktop/ui" });
    yield* desktop.apis.add(ctx, {
      handle: ({ office, request, path }) => knowledgeApi(office.dir, request.method, path, new URL(request.url).searchParams, ctx.settings.maintenance),
      events,
    });
  }),
});