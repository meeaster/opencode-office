# ChatGPT apps

Use linked ChatGPT connectors from OpenCode, Executor or both. The host needs Linux with systemd user services and a Codex CLI on the service's PATH. [Office.Codex](../codex/README.md) can install it. Run `codex login` on the host and sign in with ChatGPT.

In `office.ts`, after `yield* Office.Standard()`, select each package once:

```ts
yield* Office.Systemd();
yield* Office.ChatGPTApps({ connectors: ["gmail"] });
```

You can also import `{ ChatGPTApps }` from `@office/core/chatgpt-apps`. Run `office sync`, then `office up` to generate the two service keys and start the bridge. Reload OpenCode to pick up its delivered plugin and settings.

## Choose connectors

`connectors` accepts display names, slugs or connector IDs, ignoring case. The default is an empty list. To find available connectors before selecting any, call this in OpenCode Code Mode:

```js
return await tools["chatgpt-apps"].list_connectors({})
```

The result includes each connector's `id`, `name`, `slug` and `selected` status, even for connectors hidden from the picker. Discovery filters known internal services and caches successful listings for five minutes. Listing doesn't enable any server.

- `executor_app` defaults to `false`. Enabling it requires the Executor package.
- `opencode_mcp` defaults to the opposite of `executor_app`. Set both to `true` to use both clients. Direct servers are named `chatgpt-<slug>`.
- `show_unselected_connectors` defaults to `false`. Setting it to `true` allows direct access to other linked connectors and adds them to OpenCode's picker as initially disabled servers. Executor always enforces the selection on both list and call, even for cached tool names.

The host bridge reads synced settings on every request. Run `office sync` after changing the selection or routes, and reload OpenCode for its picker and discovery tool to reflect the change.

## Connect Executor

For Executor alone, use this selection after Standard:

```ts
yield* Office.Systemd();
yield* Office.Executor();
yield* Office.ChatGPTApps({ connectors: ["gmail"], executor_app: true });
```

Run `office sync` and `office up`. To deploy separately, run `office apps deploy`. The Executor container must be able to reach host loopback via `host.docker.internal`. Open the connection link printed by deploy. In your terminal, pipe the key to your clipboard tool, for example on Wayland:

```sh
office secrets get chatgpt-apps CHATGPT_APPS_BRIDGE_KEY | wl-copy
```

Paste it into **Host bridge key**. All callers of that account share the bridge key and the host's ChatGPT identity. Executor asks for approval before tools not marked read-only. Search the `chatgpt-apps` namespace through `office-executor` and try a read-only tool such as listing labels.

## Host bridge

Only the bridge requests an access token from the local Codex `app-server`. Codex owns login storage and refresh. No token goes in office settings. OpenCode uses a separate generated key for discovery and direct requests. This integration relies on Codex's RPC and ChatGPT's internal apps endpoint; changes to either may require a package update.

The systemd user service `office-<office>-pkg-chatgpt-apps.bridge.service` listens on IPv4 loopback. If you change `bridge_port` (default `41442`, range 1024–65535), sync, restart that unit with `systemctl --user restart`, then run `office up` and reconnect the Executor account if enabled. The port isn't in the unit, so changing it alone doesn't trigger a restart.

`office check` and `office up` verify that the main process owns the sole listener and answers authenticated MCP initialization on each enabled route. With both routes off, the probe uses an authenticated `GET /ready`. Neither probe contacts ChatGPT. Verify login and connector access through a client. A changed start script or bridge bundle takes effect with `office up --upgrade`.

## Development

From the repository root, run `pnpm run build:chatgpt-apps` after changing the bridge or its imports. Commit `bridge/dist/main.js` with the source. The delivered service needs no dependency install. Run `./bin/test ./packages/chatgpt-apps/test` and `pnpm run typecheck`. Executor checks the app against its running version at deploy time.
