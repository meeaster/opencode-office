import { Effect } from "effect";
import { desktop } from "@office/core/desktop/handles";
import type { DesktopApi } from "@office/core/desktop/handles";
import { Package } from "@office/core/sdk";
import type definition from "./office.ts";
import { inventory } from "./desktop/server/inventory.ts";
import { watchPackages } from "./desktop/server/events.ts";

export const handle: DesktopApi = ({ office, request, path }) => {
  if (request.method !== "GET") {
    return Effect.succeed(Response.json({ error: "Read only" }, { status: 405, headers: { Allow: "GET" } }));
  }
  if (path !== "/packages" || new URL(request.url).search) {
    return Effect.succeed(Response.json({ error: "Not found" }, { status: 404 }));
  }
  return inventory(office.dir).pipe(
    Effect.map(packages => Response.json({ packages }, { headers: { "Cache-Control": "no-store" } })),
    Effect.catch(() => Effect.succeed(Response.json({ error: "Cannot read package selection or publication." }, { status: 503 }))),
  );
};

export default Package.integration<typeof definition>()({
  setup: ctx => Effect.gen(function* () {
    yield* desktop.pages.add(ctx, { directory: "desktop/ui" });
    yield* desktop.apis.add(ctx, { handle, events: ({ office, invalidate }) => watchPackages(office.dir, invalidate) });
  }),
});
