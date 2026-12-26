# Package API

Register the page and API independently under the same contributor ID in a Home Manager module. Guard contributions with the contributor's enable flag, if it has one, and `config.office.desktop.enable`. For example:

```nix
{ config, lib, ... }: {
  config = lib.mkIf config.office.desktop.enable {
    office.desktop.pages.reports = ./ui;
    office.desktop.apis.reports = ./api.mjs;
  };
}
```

The Bun module `api.mjs` exports `handle({ office, tools, request, path })` returning a `Response` or a promise of one. Desktop strips `/api/reports` from `path`. For `GET /api/reports/summary`:

```js
export function handle({ office, path }) {
  if (path === "/summary") return Response.json({ name: office.name })
  return Response.json({ error: "Not found" }, { status: 404 })
}
```

For relative imports, include the directory in the store with `office.desktop.apis.reports = "${./server}/api.mjs";`. Use `tools.<id>.bins.<name>` for generation-bound commands. Existing Effect handlers use `nix/modules/desktop/adapt.nix` and a Bun adapter such as `nix/modules/workflows/desktop.mjs`.

The server checks the bearer token and accepts only GET. The handler still owns validation and access decisions. Root workspace reads at `office.dir`. Look up identifiers in a known inventory before opening a file. Keep operations read-only. Return only the fields the page uses. Distinguish missing records, failed reads and empty collections. Verify an authenticated call through the running service and test invalid paths and failed operations.

## Live updates

An optional `events({ office, tools, invalidate })` export starts one watcher per contributor, shared by all clients. Call `invalidate(key)` with a short public resource identifier, never file contents, credentials or error details. Call `invalidate()` after arming a watch or if changes may have been missed. Handle watcher failures and restart in the adapter.

The host batches distinct keys over 150 ms; more than 32 keys or a key over 512 characters falls back to a snapshot. The read-only `GET /events` stream sends a `{"ready":["reports"]}` greeting and `{"owner":"reports","keys":["summary"]}` invalidations as single-line SSE data. Use the [page hook](ui.md) to fetch the actual data through the package API.
