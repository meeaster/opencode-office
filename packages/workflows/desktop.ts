import { Effect } from "effect";
import { desktop } from "@office/core/desktop/handles";
import type { DesktopApi } from "@office/core/desktop/handles";
import { Package } from "@office/core/sdk";
import type definition from "./office.ts";
import { watchWorkflows } from "./desktop/server/events.ts";
import { workflowsApi } from "./desktop/server/api.ts";

export const handle: DesktopApi = ({ office, request, path }) => workflowsApi(office.dir, request.method, path, new URL(request.url).searchParams);

export default Package.integration<typeof definition>()({
  setup: ctx => Effect.gen(function* () {
    yield* desktop.pages.add(ctx, { directory: "desktop/ui" });
    yield* desktop.apis.add(ctx, { handle, events: ({ office, invalidate }) => watchWorkflows(office.dir, invalidate) });
  }),
});
