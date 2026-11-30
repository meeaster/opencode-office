# github

An `office` package: sessions reach GitHub through GitHub's own [remote MCP server](https://github.com/github/github-mcp-server/blob/main/docs/remote-server.md) as the `github` MCP server, with a token the owner stores encrypted in the office, through the `github` Executor app, or both.

## Install

It is built into `office`. In `office.yaml`:

```yaml
packages:
  - name: github
```

Then run `office sync` and commit what it wrote: the package in `.office/packages/github/`, which updates with `office` and is read-only there. Provide the token (below).

| Setting | |
|---|---|
| `opencode_mcp` | Whether OpenCode registers the `github` MCP server, with the token; `true` by default. See "Connecting sessions directly" |
| `executor_app` | Whether sessions reach GitHub through the `github` Executor app; `false` by default. `true` needs the `executor` package, and `office sync` stops naming it when `office.yaml` doesn't select it. See "Connecting through Executor" |
| `readonly` | Whether the `github` MCP server offers only GitHub's read tools; `false` by default. The plugin sends GitHub's `X-MCP-Readonly: true` header. Only read with `opencode_mcp` |

So an office has the `github` MCP server alone (the default), both (`executor_app: true`), the Executor app alone (`executor_app: true` and `opencode_mcp: false`), or neither. The `github` skill every session gets says which this office has, keeps only the sections for the routes that are on, and, for the server, whether the token is missing or can't be decrypted on this machine. With both, it tells sessions to prefer the server's tools, which are called directly, and use the app for what they don't cover or when the user asks.

A change to any of them reaches sessions when `office sync` writes the resolved settings, without restarting OpenCode.

## Connecting sessions directly

With `opencode_mcp` on, sessions connect to `https://api.githubcopilot.com/mcp/` (GitHub's default toolsets) with a token, which acts as the account that created it. While the route is on, the package declares the secret `GITHUB_TOKEN`, which the office's owner provides; `office check` warns until it is there. GitHub's server has no client registration for OAuth sign-in, so a person makes a token once per office:

1. At https://github.com/settings/personal-access-tokens, create a fine-grained token for the repositories sessions may use, with read-only permissions if the office should only read. With `readonly: true` as well, sessions see only read tools, and GitHub refuses a write the token isn't permitted.
2. In your own terminal, from the office:

   ```sh
   office secrets set github GITHUB_TOKEN
   ```

   It asks for the token without echoing it (or reads one line from standard input), checks that it starts with a prefix GitHub's server accepts (`github_pat_`, `ghp_`, `gho_`, `ghu_`, `ghs_`, or is an old 40-character hexadecimal token), and stores it encrypted in `secrets/provided/github.enc.json` (see "Provided secrets" in the `office` README). Commit that file.

Sessions get the `github` tools within seconds: the plugin decrypts the token with the office's SOPS and this machine's age identity when it loads and whenever `secrets/provided/github.enc.json` changes, and has OpenCode load its MCP servers again, so storing, replacing or removing the token (`office secrets remove github GITHUB_TOKEN`) needs no restart. The token is decrypted into the plugin's memory only: it is never in a file in plaintext, a process's environment, a log or the applied settings. To cut sessions off, revoke the token on GitHub, which takes effect at once, and remove it.

When there's no token, or this machine can't decrypt the file (another machine's identity), there is no `github` MCP server, and the skill tells sessions which, and which command provides the token. A token GitHub refuses still registers the server, which then fails to connect; OpenCode's `/mcps` shows it.

## Connecting through Executor

With `executor_app: true` and the `executor` package selected, the package's adapter for `@office/executor` (`executor.ts`) offers `executor-app/`, which `office up` and `office apps deploy` deploy as the `github` app. It mounts GitHub's MCP server under `mcp` and the rest of the GitHub REST API under `api`, asks for approval before every tool that isn't read-only, and uses the GitHub accounts people connect in Executor, by OAuth or a personal access token; see [its README](executor-app/README.md).

```yaml
packages:
  - name: executor
  - name: github
    settings:
      executor_app: true
      # opencode_mcp: false  # the Executor app alone
```

The app's slug is `github`. An office that also has its own `executor-apps/github/`, or lists `github` in the executor package's `catalog_apps`, can't deploy both: deploy and check name the clash. Remove the office's own folder and catalog entry, and delete a `github` app installed from Executor's catalog in Executor's dashboard, before turning the app on here.

## What it holds

| Path | |
|---|---|
| `office.ts` | The settings above, and `GITHUB_TOKEN`, which it declares while the `github` MCP server is on and the owner provides with `office secrets set` |
| `executor.ts` | The adapter the `executor` package runs while selected: it offers `executor-app/` while `executor_app` is on |
| `executor-app/` | The `github` Executor app: GitHub's MCP server and its REST API, with GitHub's OAuth or a personal access token |
| `plugin/index.ts` | The OpenCode plugin, copied to `.opencode/plugins/github`. It registers the `github` MCP server while `opencode_mcp` is on and the token decrypts, with `readSecret` of `@office/secrets/applied`, adds `X-MCP-Readonly: true` with `readonly`, and gives the skill only the sections for the routes that are on and the token's state. It decrypts the token again and reloads MCP and the skill when `secrets/provided/github.enc.json` changes, and reloads them when settings or the published package change |
| `skills/github/` | The skill every session gets: which route to use, and what to tell the user when the office isn't connected yet |
