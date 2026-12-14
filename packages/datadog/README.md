# Datadog

Add this after `Office.Standard()` in `office.ts`:

```ts
yield* Office.Datadog();
```

This registers [Datadog's remote MCP server](https://docs.datadoghq.com/bits_ai/mcp_server/) with the managed OpenCode server and installs Datadog's [`pup` CLI](https://github.com/DataDog/pup) as a shared tool. Each uses its own login. Neither needs a key in `office.ts`.

If your organization isn't on US1, set its site:

```ts
yield* Office.Datadog({ site: "datadoghq.eu" });
```

Run `office sync` and `office up` to install the CLI. The MCP configuration takes effect when OpenCode restarts. If `office check` reports a pending restart, use `office setup` from a separate terminal to restart the managed server, or `office up --upgrade` to apply all pending upgrades.

## Sign in to Datadog MCP

1. In OpenCode connected to the office's server, run `/mcps`, select `datadog` and sign in. Approve access in your browser.
2. If the browser cannot reach the local callback (for example, with WSL or SSH), paste the callback URL into OpenCode's sign-in prompt.
3. Check that `datadog` shows as connected and ask a new session to list recent monitors or search logs.

The server is `https://mcp.<site>/v1/mcp`. The site must be your organization's, or the sign-in fails. OpenCode manages the login on the server machine; sessions using that server can use the connected account. The package sets `mcp.servers.datadog`. An entry in the office's own `.opencode/opencode.json(c)` takes precedence.

From a terminal authenticated to the managed server, use `opencode --server <URL> mcp auth datadog`, `opencode --server <URL> mcp list` or `opencode --server <URL> mcp logout datadog`.

## Sign in to pup

Run these in your own terminal with the office environment loaded:

```sh
pup --version
pup auth login
```

Off US1, pass the same site as the package setting, for example `pup auth login --site datadoghq.eu`. pup keeps its login in your user account, separate from the MCP login. Leave upgrades and removal of the executable to Office (`office bump` moves it to a newer release).

## Settings

| Setting | Default | Effect |
|---|---|---|
| `site` | `"datadoghq.com"` | The organization's Datadog site: `datadoghq.com` (US1), `us3.datadoghq.com`, `us5.datadoghq.com`, `datadoghq.eu`, `ap1.datadoghq.com` or `ap2.datadoghq.com`. Datadog's government site doesn't serve MCP and is rejected. |
| `toolsets` | unset | Datadog MCP toolsets to serve, such as `["core", "apm"]` or `["all"]`, sent as `?toolsets=`. Unset serves Datadog's default set. |
| `opencode_mcp` | `true` | Register `datadog` with OpenCode. Set to `false` for pup only. |
| `pup` | `true` | Install `pup`. Set to `false` for MCP only. |

Disabling a connection leaves its login in place. After `office sync`, `office up` removes a disabled CLI from the office's PATH. Removing the MCP entry requires a server restart.

pup isn't in mise's registry; Office installs it through mise's GitHub backend as `github:DataDog/pup`, at least version 3.2.1, subject to the office's minimum release age.
