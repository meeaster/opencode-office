# Package API

In the contributor’s `Package.declare` metadata, add `integrations: { desktop: "./desktop.ts" }`. A package with no selected Desktop must still load. Keep imports of the provider in the integration and its own supporting modules. The application name, package directory and URL prefix come from the registration, not the client.

```ts
import { Effect } from "effect";
import { Package } from "@office/core/sdk";
import { desktop } from "@office/core/desktop/handles";
import type { DesktopApi } from "@office/core/desktop/handles";
import type definition from "./office.ts";

const handle: DesktopApi = ({ office, path, request }) => Effect.gen(function* () {
  if (request.method === "GET" && path === "/summary") {
    return Response.json({ name: office.name });
  }
  return Response.json({ error: "Not found" }, { status: 404 });
});

export default Package.integration<typeof definition>()({
  setup: ctx => Effect.gen(function* () {
    yield* desktop.apis.add(ctx, { handle });
    yield* desktop.pages.add(ctx, { directory: "desktop/ui" });
  }),
});
```

For a package `reports` this GET is `/api/reports/summary`. The server checks the bearer token and selects the package; the handler still owns validation and access decisions. Use the existing package model for business rules. Root file reads at `office.dir`. Look up identifiers in a known inventory before opening a file. Decode request data at the boundary. Desktop accepts only GET. Keep all operations read-only. Return only the fields the page uses. A missing record, a failed read and an empty collection are different UI states.

Use `FileSystem` from Effect and `ChildProcess` from `effect/process` in the integration. Verify an actual authenticated call through the running service and test invalid paths and failed operations.


## Live updates

Supply an optional `events` alongside `handle` in `desktop.apis.add`. It is
a long-lived Effect with the same services plus a scope. Desktop runs one
source per package in the server, shared by all authenticated clients.
Use a scoped watch of the authoritative data, for example for an existing
reports directory:

```ts
const events: DesktopEvents = ({ office, invalidate }) => Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.watch(join(office.dir, "reports"), { onReady: () => invalidate() }).pipe(
    Stream.runForEach(() => Effect.sync(() => invalidate("summary"))),
  );
  return yield* Effect.fail(new Error("Report watcher closed"));
});
```

Call `invalidate(key)` with a short public resource identifier, never file
contents, credentials or error details. Call `invalidate()` after arming a
watch or if changes may have been missed. Desktop logs a failed source,
closes its scope and restarts it. The host supplies the owner and batches
distinct keys over 150 ms; more than 32 keys or a key over 512 characters
falls back to a snapshot. The read-only `GET /events` stream sends a
`{"ready":["reports"]}` greeting and `{"owner":"reports","keys":["summary"]}`
invalidations as single-line SSE data. Use the [page hook](ui.md) to fetch
the actual data through the package API.
