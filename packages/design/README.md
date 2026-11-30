# design

An `office` package: the office runs its own [Doop](https://github.com/kgoedecke/doop), a design canvas that people and agents edit together live, and sessions reach it as the `doop` MCP server, through the `doop` Executor app, or both. People open the canvas in the browser; agents design on it through Doop's MCP tools, and the result is the same canvas for both.

## Install

It is built into `office`. In `office.yaml`:

```yaml
packages:
  - name: design
```

Then run `office sync` and commit what it wrote: the package in `.office/packages/design/`, which updates with `office` and is read-only there, and `.opencode/doop/.gitignore`. Run `office up`, which builds Doop's image (the first build takes a few minutes), generates its secrets and starts Doop and its database. Doop opens at `http://localhost:41441`.

| Setting | |
|---|---|
| `port` | The loopback port Doop is published on; `41441` by default. Doop listens on the same port inside its container. This setting is authoritative: shell `DOOP_PORT` does not override it. Read with either route, and with neither |
| `url` | The exact address the browser opens, when a reverse proxy such as a Tailscale Service fronts Doop, such as `https://doop.<tailnet>.ts.net`, without a trailing slash. Empty by default, for `http://localhost:<port>`, or `http://doop.localhost:<port>` with the Executor app's sign-in (see "One address for the browser and Executor"). Doop builds sign-in and every link it hands out on this address, so use exactly it. Read with either route, and with neither |
| `executor_app` | Whether sessions reach Doop through the `doop` Executor app; `false` by default. `true` needs the `executor` package, and `office sync` stops naming it when `office.yaml` doesn't select it. See "Connecting through Executor" |
| `opencode_mcp` | Whether OpenCode registers the `doop` MCP server, with the agent key; left out, the opposite of `executor_app`. See "Connecting sessions directly" |
| `oauth` | Whether the Executor app offers signing in to Doop beside the agent key; `true` by default, and only read with `executor_app`. `false` offers the agent key alone |

So an office has the `doop` MCP server alone (the default), the Executor app alone (`executor_app: true`), both (`executor_app: true` and `opencode_mcp: true`), or neither (`opencode_mcp: false`), when people design only in the browser. The `doop` skill every session gets says which this office has:

| Routes | What the skill tells a session |
|---|---|
| `doop` MCP server | Use the server's tools; when there are none, how the user saves an agent key. The Executor section is left out |
| Executor app | Find the `doop` app's tools with `office-executor`, and how the user connects the app's account; there is no `doop` MCP server. The key file's section is left out |
| Both | Both sections. Prefer the `doop` MCP server's tools when the session has them, since they are called directly, without Executor's search and approvals; use the app when the server has no tools and the user doesn't want to save a key, or when they ask for it; keep to one within a task, since the two may connect different Doop accounts and Doop attributes edits to the one that made them |
| Neither | Only where Doop opens, that the session has no Doop tools, and which setting gives sessions them |

A change to any of them reaches sessions (their connection, and the address the skill gives them) when `office sync` writes the resolved settings, without restarting OpenCode. Run `office up` afterward to apply it to Doop too. If MCP tried the new address before Doop started listening there, reconnect `doop` in OpenCode's `/mcps` menu.

## Connecting sessions directly

With `opencode_mcp` on (the default without `executor_app`), sessions sign in to Doop with an agent key, which acts as the account that created it: the same canvases and access, and edits attributed to that account. Doop only mints keys for a signed-in account, so a person does this once per office:

1. Open Doop and sign up. Without email configured, Doop signs up without verification; the account is yours.
2. Under **Settings → Agent keys**, create a key, named after the office.
3. Save it from the office root, without it passing through a shell history or a chat:

   ```sh
   (umask 077; read -rs key && printf '%s\n' "$key" > .opencode/doop/agent-key)
   ```

Sessions get the `doop` tools within seconds: the plugin watches `.opencode/doop/` and has OpenCode load its MCP servers again when the key is saved, replaced or deleted. `.opencode/doop/` ignores everything in it but its `.gitignore`, so the key is never committed. To cut sessions off, revoke the key in Doop's settings, which takes effect at once, and delete the file.

The plugin reads the key whenever OpenCode loads its MCP servers and connects to `http://localhost:<port>/mcp`.

### The key in the office's encrypted secrets

Instead of the file, an office whose OpenCode server office manages (`opencode.managed: true`) can keep the key in its encrypted server secrets, `secrets.server` in `office.yaml` (see "Managed OpenCode" and "Portable secrets" in the `office` README). The server gets each of that file's keys as an environment variable when it starts, and the plugin takes the agent key from `DOOP_AGENT_KEY` when it is set and not empty. It wins over `.opencode/doop/agent-key` when both exist; the skill then tells sessions the key comes from there, so they don't ask the user to save the file.

1. Create the key in Doop as in step 2 above.
2. Open the encrypted file in the editor, from the office root: `sops secrets/server.enc.yaml` (the file `secrets.server` names; with none yet, add `server: secrets/server.enc.yaml` under `secrets:` and extend `.sops.yaml`'s creation rule as the `office` README says). Add a line `DOOP_AGENT_KEY: "<the key>"`, quoted, and save. The key goes through the editor only, never a command line, shell history or chat.
3. From a terminal outside OpenCode, run `office up --upgrade`, which restarts the managed server with the new file; until then `office up` reports the change as pending and `office check` says `restart pending`. `office setup` offers the same restart.
4. Commit the encrypted file. Delete `.opencode/doop/agent-key` if there was one; it would be used again if the variable were removed.

The key reaches the server and every process it starts, sessions' shells included, as the key file is readable to them; it is never passed to Doop's containers, logged or written to the applied settings. Unlike the file, which the plugin watches, a key in the environment changes only when the server restarts: after replacing or removing it, run `office up --upgrade` again. To cut sessions off, revoke the key in Doop. An office whose OpenCode server office doesn't manage gets no server secrets, so it keeps the key file.

Doop's browser sign-in for MCP clients (OAuth) isn't used here: OpenCode would have to reach the address Doop advertises from wherever it runs. The Executor app below offers it.

## Connecting through Executor (prototype)

With `executor_app: true` and the `executor` package selected, sessions reach Doop through the package's `doop` Executor app: the package's adapter for `@office/executor` (`executor.ts`) offers `executor-app/`, which deploys as `doop`, and the skill tells agents to find the tools with `office-executor`. Unless `opencode_mcp: true` keeps it, the plugin stops registering the `doop` MCP server (even if a key file is there). The app proxies Doop's own MCP tools, with Doop's server instructions, and asks for approval before the tools Doop marks destructive, such as `delete_frame`. It has one Doop account linked for everyone (an app-scope account), so every session designs as the person who connected it, and no key lands in the office folder.

```yaml
packages:
  - name: executor
  - name: design
    settings:
      executor_app: true
      # opencode_mcp: true  # keeps the doop MCP server too
```

With both on, the server and the app are separate connections: the key file's (or `DOOP_AGENT_KEY`'s) account and the app's account, which may be different people. Doop's address follows `executor_app` and `oauth` alone, and the server connects at `http://localhost:<port>/mcp` with its key at any address, so the two don't interfere.

Out of the box this offers two ways to connect, **Sign in with Doop** (OAuth) and **Agent key**, and Doop opens at `http://doop.localhost:<port>` (below). With `oauth: false` the app offers only the agent key and Doop stays at `http://localhost:<port>`.

1. `office sync`, then `office up`, which restarts Doop at its new address and deploys the app. An office that ran Doop before the package's compose file gained the alias and address rule keeps running its applied copy: `office up` says the file changed, and `office up --upgrade` applies it, after backing up Doop's volumes. Until then Doop isn't at `http://doop.localhost:<port>`. Deploy prints a link to Executor's connect page while the app has no Doop account.
2. The person whose Doop account it is opens Doop and signs in (or signs up), in the browser they'll open the link in. Do this first; see "Signing in" below.
3. They open the link, signed in to Executor, and choose:
   - **Sign in with Doop**: Doop authorizes at once and Executor saves the account, with no key to copy.
   - **Agent key**: they create one in Doop under **Settings → Agent keys** and enter it in Executor's form. The app's account check connects to Doop's MCP server with it and without it, so a refused key shows in Executor.
4. Sessions anywhere in the office find the tools with `office-executor`'s `search` (namespace `doop`). An agent can also request a new connect link itself, as Executor's `code-mode` skill describes.

Executor runs in the office's compose project. The app sends agent keys to Doop at `http://doop:<port>/mcp` and OAuth tokens to Doop's advertised address; those are the hosts an account's credential may go to. Changing `port` means connecting the account again: an account keeps the hosts it was connected with.

### One address for the browser and Executor

Executor discovers Doop's OAuth server, registers a client, and exchanges the code from its own container, and Doop advertises its `BETTER_AUTH_URL` as the issuer and every endpoint, whatever address it was reached at. At `http://localhost:<port>` those requests would reach Executor itself. So the package picks one address that works from both sides, by one rule in `compose.yaml` (which sets `BETTER_AUTH_URL` when Doop starts), the plugin (the address the skill gives agents) and the app (`executor-app/address.ts`):

| Settings | Doop's address |
|---|---|
| `url` set | `url`, as before |
| `executor_app` and `oauth` on, no `url` | `http://doop.localhost:<port>` |
| otherwise, including every office without the Executor app | `http://localhost:<port>`, as before |

Browsers resolve every `*.localhost` name to loopback, the published port, and `compose.yaml` gives the `doop` service the alias `doop.localhost` on the compose network, so Executor reaches the same name. Doop's own Chromium, which renders screenshots from that address, resolves it to itself. With an explicit `url`, OAuth works only if Executor's container also reaches that name; an HTTPS address behind a reverse proxy, such as a Tailscale Service, isn't tested.

Signing in to Doop at `http://localhost:<port>` still works, but OAuth sign-in uses the session at the advertised address, so sign in there.

### Signing in

Doop v0.15.0's sign-in page doesn't return to an OAuth sign-in that started while the person was signed out: after the password sign-in it stays on the sign-in page, and reloading shows their canvases. The sequence that works:

- Sign in to Doop at its address first, then choose **Sign in with Doop** in Executor: Doop authorizes at once.
- If they started signed out, sign in when Doop asks, then open the same connect link again and choose **Sign in with Doop** again. The request is still pending, and Doop now authorizes at once.

### Changing settings

Turning `oauth` on or off, or changing `url` while it's on, changes the app's provider, so the account must be connected again; the next `office up` or `office apps deploy` prints a new link. Those changes, and turning `executor_app` on or off with `oauth` on, move Doop's address: run `office up`, and sign in to Doop at the new address.

Turning `executor_app` off, with `opencode_mcp` left out, brings the `doop` MCP server back, with the key file or `DOOP_AGENT_KEY`, if either is still there; otherwise sessions need a new key, as in "Connecting sessions directly". It doesn't remove the app or its account from Executor; delete them in Executor's dashboard if they're no longer wanted. Turning `opencode_mcp` on or off needs only `office sync`.

## What it holds

| Path | |
|---|---|
| `compose.yaml` | The `doop` and `doop-db` services, the `doop-pg` database volume and the `doop-assets` volume for uploaded images, fonts and previews, added to the office's compose project (see "Services" in the `office` README). Doop publishes no image, so `doop` builds upstream's Dockerfile from the commit of the release it pins, v0.15.0; `doop-db` is Postgres 16, the version upstream runs, pinned by digest. Doop runs with ChatGPT subscription sign-in off (`CHATGPT_CONNECT_DISABLED`); people connect model API keys in its settings instead. `doop` answers to the alias `doop.localhost` on the compose network, and its command sets `BETTER_AUTH_URL` by the address rule above before running upstream's own |
| `office.ts` | The settings above and the secrets `office up` generates once into the state folder's `data/secrets/generated/design.env`: `DOOP_BETTER_AUTH_SECRET` (signs sessions), `DOOP_SECRETS_ENCRYPTION_KEYS` (encrypts the model keys and tokens people connect) and `DOOP_DB_PASSWORD` (Postgres; set only when the database is created, so deleting its line breaks the connection rather than rotating it) |
| `executor.ts` | The adapter the `executor` package runs while selected: it offers `executor-app/` while `executor_app` is on |
| `executor-app/` | The `doop` Executor app the `executor` package deploys while `executor_app` is on: `address.ts` holds the address rule, `doop.ts` declares the Doop provider (agent key, and OAuth when `oauth` is on) with an MCP health check, `index.ts` proxies Doop's MCP tools with approval for destructive ones, and `package.ts` holds the settings' defaults, which deploy replaces with the office's |
| `plugin/index.ts` | The OpenCode plugin, copied to `.opencode/plugins/design`. It registers the `doop` MCP server while `opencode_mcp` is on (by default, while `executor_app` is off) and there is a key, `DOOP_AGENT_KEY` or else the key file, and gives the skill only the sections for the routes that are on. It reloads MCP when the key file changes and reloads MCP and the skill when settings or the published package change |
| `skills/doop/` | The skill every session gets: when to use Doop, to load Doop's own guide first, where the user opens the canvas, and what to tell the user when the office isn't connected yet, one section per route |
| `seed/.opencode/doop/.gitignore` | Declared in `office.ts` as a seed, laid down once in the office as `.opencode/doop/.gitignore` whichever routes are on, so a route turned on later finds the folder the plugin watches: keeps the agent key out of git |

## Upgrading Doop

The release is pinned in `compose.yaml`, so a new `office` with a newer Doop changes it in `.office/packages/design/` on `office sync`. `office up` keeps running the applied copy until `office up --upgrade`, which stops Doop, backs up `doop-pg` and `doop-assets` to the state folder's `backups/`, builds the new release and starts it; Doop migrates its database when it starts.
