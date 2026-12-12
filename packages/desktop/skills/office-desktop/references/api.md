# Package API

In the contributor's `package.json`, add `"@office/desktop": "./desktop.ts"` to `office.integrations`. A package with no selected Desktop must still load. Keep imports of the provider in the integration and its own supporting modules. The application name, package directory and URL prefix come from the registration, not the client.

```ts
import { Effect } from "effect";
import { Package } from "@office/sdk";
import { desktop } from "@office/desktop";
import type { DesktopApi } from "@office/desktop";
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
