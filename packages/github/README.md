# github

An `office` package: sessions reach GitHub through GitHub's own [remote MCP server](https://github.com/github/github-mcp-server/blob/main/docs/remote-server.md) as the `github` MCP server, with a token the owner stores encrypted in the office, through the `github` Executor app, or both. It also installs the tools agents check GitHub Actions workflows with, and act, to run them locally, unless `act: false` turns it off.

## Install

In `office.ts`, add `import { GitHub } from "@office/core/github"` at module scope. Inside the generator after `Standard`, add or edit this call:

```ts
yield* GitHub();
```

Run `office sync` and review any changes to `office.lock`. Leave the delivered package out of Git. Run `office up`, which installs the workflow tools (see "Workflow tools"). Provide the token (below).

| Setting | |
|---|---|
| `opencode_mcp` | Whether OpenCode registers the `github` MCP server, with the token; `true` by default. See "Connecting sessions directly" |
| `executor_app` | Whether sessions reach GitHub through the `github` Executor app; `false` by default. `true` needs the `executor` package, so include `yield* Executor()` in the same program. See "Connecting through Executor" |
| `readonly` | Whether the `github` MCP server offers only GitHub's read tools; `false` by default. The plugin sends GitHub's `X-MCP-Readonly: true` header. Only read with `opencode_mcp` |
| `act` | Whether the office installs [act](https://github.com/nektos/act), to run workflows locally in Docker; `true` by default. Set `false` in an office without Docker. See "Workflow tools" |

So an office has the `github` MCP server alone (the default), both (`executor_app: true`), the Executor app alone (`executor_app: true` and `opencode_mcp: false`), or neither. The `github` skill every session gets says which this office has, keeps only the sections for the routes that are on, and, for the server, whether the token is missing or can't be decrypted on this machine. With both, it tells sessions to prefer the server's tools, which are called directly, and use the app for what they don't cover or when the user asks.

Run `office sync` after editing settings. Sessions pick up the new settings when OpenCode reloads the delivered plugin. Turning `act` on or off also needs `office up`, which installs act or takes it off sessions' PATH.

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

With `executor_app: true` and the `executor` package selected, the package's adapter for `@office/core/executor/handles` (`executor.ts`) offers `executor-app/`, which `office up` and `office apps deploy` deploy as the `github` app. It mounts GitHub's MCP server under `mcp` and the rest of the GitHub REST API under `api`, asks for approval before every tool that isn't read-only, and uses the GitHub accounts people connect in Executor, by OAuth or a personal access token; see [its README](executor-app/README.md).

```ts
// import { Executor } from "@office/core/executor";
yield* Executor();
// import { GitHub } from "@office/core/github";
yield* GitHub({ executor_app: true, opencode_mcp: false });
```

The app's slug is `github`. An office that also has its own `executor-apps/github/`, or lists `github` in the executor package's `catalog_apps`, can't deploy both: deploy and check name the clash. Remove the office's own folder and catalog entry, and delete a `github` app installed from Executor's catalog in Executor's dashboard, before turning the app on here.

## Workflow tools

Every office that selects the package gets these on its sessions' PATH, through the office's tools (see "Tools" in the `office` README), at least at these versions:

| Tool | Minimum | |
|---|---|---|
| [actionlint](https://github.com/rhysd/actionlint) | 1.7.12 | Checks workflows: syntax, expressions, action inputs, and the shell in `run:` scripts through shellcheck |
| [shellcheck](https://github.com/koalaman/shellcheck) | 0.11.0 | Installed for actionlint |
| [zizmor](https://github.com/zizmorcore/zizmor) | 1.33.1 | Audits workflows for security problems: template injection, unpinned actions, excessive permissions, credential leaks |
| [act](https://github.com/nektos/act) | 0.2.99 | Unless `act: false`. Runs workflows locally in Docker |

The package leaves each tool's own configuration in charge: a repository's `.github/actionlint.yaml`, `.github/zizmor.yml` and `.actrc`, where act's runner image is chosen. Nothing runs them automatically; the `github` skill tells agents to run `actionlint` and `zizmor --offline .` after editing anything under `.github/`, and, with `act` on, which act commands they may run on their own and that a real run needs the user's say-so.

zizmor runs offline: `GITHUB_TOKEN` stays with the `github` MCP server, and the skill has agents pass `--offline`, so zizmor skips its online audits even when a session's environment has a `GH_TOKEN` or `GITHUB_TOKEN` of its own.

act needs a Docker daemon, which the office doesn't manage. With `act` on, the default, `office check` warns when `docker info` fails; an office without Docker sets `act: false`:

```ts
// import { GitHub } from "@office/core/github";
yield* GitHub({ act: false });
```

## What it holds

| Path | |
|---|---|
| `office.ts` | The settings above; `GITHUB_TOKEN`, which it declares while the `github` MCP server is on and the owner provides with `office secrets set`; the workflow tools it requires; and the check that warns when act is on and Docker doesn't answer |
| `executor.ts` | The adapter the `executor` package runs while selected: it offers `executor-app/` while `executor_app` is on |
| `executor-app/` | The `github` Executor app: GitHub's MCP server and its REST API, with GitHub's OAuth or a personal access token |
| `plugin/index.ts` | The OpenCode plugin, bundled into `.opencode/plugins/github`. It registers the `github` MCP server while `opencode_mcp` is on and the token decrypts, with `readSecret` of `@office/core/secrets/applied`, adds `X-MCP-Readonly: true` with `readonly`, and gives the skill only the sections for the routes that are on, its act section only with `act`, and the token's state. It decrypts the token again and reloads MCP and the skill when `secrets/provided/github.enc.json` changes |
| `skills/github/` | The skill every session gets: which route to use, what to tell the user when the office isn't connected yet, and how to check and run workflows |
