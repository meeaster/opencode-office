---
name: executor
description: Change, add, deploy or adopt the office's Executor apps, list catalog apps, offer an Executor app from a package, let a service in compose.yaml call Executor, or handle the Executor owner's credentials.
---

# The office's Executor

`Office.Executor()` selects the Compose service and its apps. Set the dashboard port with `Office.Executor({ port: 45000 })`. The image is pinned in the package’s `compose.yaml`; after sync, `office up --upgrade` backs up both volumes before applying a changed definition. The owner’s root `compose.yaml` merges last; leave the image pin in the package for the downgrade check.

The `executor` package connects sessions to the office's Executor as the `office-executor` MCP server and deploys its apps. Use apps through `office-executor` by name; Executor's own MCP introduction and skills explain its operations.

## Credentials

The Executor owner's login and the office's key are human-only. Let the owner run `office executor credentials` in their own terminal and never capture its output in an agent transcript. Programs, including cron jobs, read `.office/executor/connection.json` for `url` and `envFile`; the key stays in the mode-0600 file it names. Never print, copy or commit the key. `office up` recovers a missing key from the encrypted owner login. For first setup, `office setup` asks for the dashboard email or reads `EXECUTOR_OWNER_EMAIL`; `office executor setup --owner-email <email>` runs this step separately. Keep `owner_store` in `Executor()` office-relative and outside `secrets/provided/`, `.office/` and `.git/`.

## Apps

| To | Do |
|---|---|
| Change or add an office app | Edit `executor-apps/<slug>/`, describe it in its `package.json`'s `description`, then run `office apps deploy` (`office up` also deploys changed apps) |
| Install a catalog app | List it by catalog ID in `yield* Executor({ catalog_apps: [...] })` in `office.ts`, sync, then run `office apps deploy`. Connect its accounts in Executor |
| Customize a catalog app | `office apps adopt <catalog-id>` copies it to `executor-apps/<catalog-id>/`; keep it in `catalog_apps`, commit the folder with its `.office-catalog`, edit it and deploy |
| Offer an app from a package | Keep the app in a folder of the package, such as `executor-app/` with its `package.json`, `index.ts` and a `package.ts` holding the settings' defaults. Declare `integrations: { executor: "./executor.ts" }` and in that adapter `yield* executor.apps.add(ctx, { directory: "executor-app" })`, with `executor` from `@office/core/executor/handles`. The app deploys under the package's namespace with a `package.ts` generated from the office's settings; the installed `design` package's `executor.ts` is the example. Verify with `office apps deploy` against a scratch office's Executor |
| Let a service in `compose.yaml` call Executor | For a package service declare `requires: ["executor"]`. Add `depends_on: [executor]`, `env_file: [{ path: "${OFFICE_STATE}/data/executor/office-executor.env", required: false }]` and `EXECUTOR_URL: http://executor:4400` to the service, then sync and run `office up`. It gets the office's key as `EXECUTOR_TOKEN` and `EXECUTOR_ORGANIZATION`; never print or copy them |

Give the user the native connect link printed by deploy for an unlinked account. To share an account across apps, a package's Executor integration can add `executor.accountLinks.add(ctx, { requirement, matchesLabel })`. Deploy matches provider IDs when both accounts expose one, falling back to the label predicate otherwise. To generate an app source file at upload, register `executor.generatedModules.add(ctx, { path, render })`. Deploy replaces the file at that path in authored apps, including root `executor-apps/`, but leaves adopted catalog source alone. An authored app with an `office.ts` needs a renderer for that path.

Removing a source doesn't uninstall an app or delete its accounts. `office check` reports a missing catalog app, an app not deployed or one on another `apps` version.