import { Effect, Queue } from "effect";
import { desktop } from "@office/core/desktop/handles";
import type { DesktopApi } from "@office/core/desktop/handles";
import { Package } from "@office/core/sdk";
import type definition from "./office.ts";
import { snapshot } from "./desktop/server/api.ts";
import type { Get } from "./desktop/server/api.ts";
import { connection, installedVersion } from "./desktop/server/local.ts";
import { watch } from "./desktop/server/events.ts";
import { contextRoute, verifiedGet } from "./desktop/server/context.ts";

export const handler = (requests: Queue.Queue<Get>, verify = verifiedGet): DesktopApi => ({ office, path, request }) => Effect.gen(function* () {
  if (request.method !== "GET") {
    return Response.json({ error: "Read only" }, { status: 405, headers: { Allow: "GET" } });
  }
  if (path.startsWith("/context/") && !new URL(request.url).search) {
    return yield* contextRoute(office, path, yield* verify(office));
  }
  if ((path !== "/snapshot" && path !== "/activity") || new URL(request.url).search) {
    return Response.json({ error: "Not found" }, { status: 404 });
  }
  const local = yield* connection(office).pipe(Effect.orElseSucceed(() => null));
  const data = yield* snapshot(office, local, path === "/snapshot");
  if (data.state === "verified" && local?.get && path === "/snapshot") {
    yield* Queue.offer(requests, local.get);
  }
  const installed = path === "/snapshot" && data.state === "verified" && local?.pid ? yield* installedVersion(local.pid) : undefined;
  return Response.json({ ...data, installed }, { headers: { "Cache-Control": "no-store" } });
});

export default Package.integration<typeof definition>()({
  setup: ctx => Effect.gen(function* () {
    const requests = yield* Queue.sliding<Get>(1);
    yield* desktop.pages.add(ctx, { directory: "desktop/ui" });
    yield* desktop.apis.add(ctx, { handle: handler(requests), events: ({ invalidate }) => watch(requests, invalidate) });
  }),
});
