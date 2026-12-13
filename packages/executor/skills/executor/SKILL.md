---
name: executor
description: Change, add, deploy or adopt the office's Executor apps, list catalog apps, offer an Executor app from a package, let a service in compose.yaml call Executor, or handle the Executor owner's credentials.
---

# The office's Executor

The `executor` package connects sessions to the office's Executor as the `office-executor` MCP server and deploys its apps. Use apps through `office-executor` by name; Executor's own MCP introduction and skills explain its operations.

## Credentials

The Executor owner's login and the office's key are human-only. Let the owner run `office executor credentials` in their own terminal and never capture its output in an agent transcript. Programs that need the key pipe `office executor token`; never print, copy or commit it. `office setup` saves the key; `office check` reports a missing one.

## Apps

| To | Do |
|---|---|
| Change or add an office app | Edit `executor-apps/<slug>/`, describe it in its `package.json`'s `description`, then run `office apps deploy` (`office up` also deploys changed apps) |
| Install a catalog app | List it by catalog ID in `yield* Executor({ catalog_apps: [...] })` in `office.ts`, sync, then run `office apps deploy`. Connect its accounts in Executor |
| Customize a catalog app | `office apps adopt <catalog-id>` copies it to `executor-apps/<catalog-id>/`; keep it in `catalog_apps`, commit the folder with its `.office-catalog`, edit it and deploy |
| Offer an app from a package | Keep the app in a folder of the package, such as `executor-app/` with its `package.json`, `index.ts` and a `package.ts` holding the settings' defaults. Declare `integrations: { executor: "./executor.ts" }` and in that adapter `yield* executor.apps.add(ctx, { directory: "executor-app" })`, with `executor` from `@office/core/executor/handles`. The app deploys under the package's namespace with a `package.ts` generated from the office's settings; the installed `design` package's `executor.ts` is the example. Verify with `office apps deploy` against a scratch office's Executor |
| Let a service in `compose.yaml` call Executor | Add `env_file: [{ path: "${OFFICE_STATE}/office-executor.env", required: false }]` and `EXECUTOR_URL: http://executor:4400` to the service, then sync and run `office up`. It gets the office's key as `EXECUTOR_TOKEN` and `EXECUTOR_ORGANIZATION`; never print or copy them |

Removing a source doesn't uninstall an app or delete its accounts. `office check` reports a missing catalog app, an app not deployed or one on another `apps` version.