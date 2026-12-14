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
| `jira` | Optional mappings from base repository or organization to Jira site for Office Desktop. No links by default. |

So an office has the `github` MCP server alone (the default), both (`executor_app: true`), the Executor app alone (`executor_app: true` and `opencode_mcp: false`), or neither. The `github` skill every session gets says which this office has, keeps only the sections for the routes that are on, and, for the server, whether the token is missing or can't be decrypted on this machine. With both, it tells sessions to prefer the server's tools, which are called directly, and use the app for what they don't cover or when the user asks.

Run `office sync` after editing settings. Sessions pick up the new settings when OpenCode reloads the delivered plugin. Turning `act` on or off also needs `office up`, which installs act or takes it off sessions' PATH.

## Office Desktop

Selecting [Desktop](../desktop/README.md) alongside GitHub adds a read-only GitHub page. It uses the active **GitHub.com account of the WSL service user's GitHub CLI**. Anyone with this office's Desktop bearer can read PR and contribution metadata that account can see, including private repositories. The session MCP token, its `readonly` setting and Executor account links do not determine this access. Desktop works with `opencode_mcp: false` and `executor_app: false`.

Use `office sync` and `office up` for initial installation, or `office sync` and `office up --upgrade` after changing the mappings or reader. If the page asks for sign-in, check `gh auth status --hostname github.com` in WSL and sign in there if needed. The reader uses Office's verified `gh` executable and stored CLI login, with prompts and token environment overrides disabled.

- **Pull requests** shows your authored PRs across accessible repositories, newest update first. When GitHub hides PRs because the CLI lacks organization SSO access, the unfiltered list shows how many it skipped on the pages loaded so far. You can keep using the list without connecting SSO. Submit title words or `#123`, an exact `owner/repository`, or a state. Open excludes drafts and Closed excludes merges. GitHub's search index can lag and only returns up to 1,000 results. Load more explicitly, 25 at a time.
- Select a PR for the current head's checks (50 per page), latest reviews, requests and merge status. Approval and passing checks are independent. A direct link can open someone else's PR without adding it to your queue.
- **Contributions** loads the last 14 UTC dates through now. GitHub's calendar can count activity omitted from the repository sample: up to 25 commit repositories and 25 each of opened PRs, reviews and issues. Access restrictions or missing fields can also limit coverage.

There is no polling. Refresh asks GitHub again, subject to cooldowns and a five-second floor on repeated refreshes. Each office's service keeps up to 32 snapshots in memory, checks the CLI viewer before reusing one and discards them on sign-out, account change or restart. Reuse lasts up to 20 seconds for active PRs, one minute for lists and ten minutes for terminal PRs and contributions. A permission change under the same account may take that long to appear. During a temporary outage the window can keep its dated result. Retry after the time shown for a rate limit.

### Jira references

```ts
yield* GitHub({
  jira: [
    { repository: "pathkit/*", site: "https://team.example.org" },
    { repository: "pathkit/relay", site: "https://example.atlassian.net" },
  ],
});
```

Use an HTTPS origin without credentials, path, query or fragment. Repository names are case-insensitive and must be unique. An exact base repository wins over `organization/*`, which only applies to GitHub organizations. Desktop recognizes exact uppercase Jira keys anywhere in the title, head branch and description, including a matching site's explicit `/browse/APP-142` URL. For example, `fix/APP-142-timeout` and `Fix APP-142` on the same PR yield one link. Text alone does not verify an issue. Select the key for a preview and **Open issue** when [Atlassian](../atlassian/README.md#jira-in-office-desktop) serves that site, or open it in the browser.

The authenticated GET API under `/api/github` serves `/pulls`, `/pull?repo=pathkit%2Frelay&number=482`, `/contributions` and `/related?site=https%3A%2F%2Fexample.atlassian.net&key=APP-142`. Related search sends the key to GitHub only for mapped scopes. It checks other authors too. Each request searches indexed titles and descriptions (25 results per page, up to 1,000), plus the 25 most recently updated PRs across the current batch of up to five mapped scopes. It checks the actual fields locally. GitHub search can lag and doesn't index head branches reliably, so older branch-only matches can be missing. **More GitHub results** follows the account- and query-bound continuation.

The GitHub reader shares up to 256 matching PR summaries across the list, inspector and related results for one minute per viewer. Descriptions stay out of the Desktop response. Refreshing related results rebuilds that site's matches from GitHub, independently of Jira's development panel.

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
| `desktop.ts`, `desktop/`, `jira.ts` | Optional Desktop registration, native page, bounded GitHub CLI reader and Jira mapping rules |
| `executor-app/` | The `github` Executor app: GitHub's MCP server and its REST API, with GitHub's OAuth or a personal access token |
| `plugin/index.ts` | The OpenCode plugin, bundled into `.opencode/plugins/github`. It registers the `github` MCP server while `opencode_mcp` is on and the token decrypts, with `readSecret` of `@office/core/secrets/applied`, adds `X-MCP-Readonly: true` with `readonly`, and gives the skill only the sections for the routes that are on, its act section only with `act`, and the token's state. It decrypts the token again and reloads MCP and the skill when `secrets/provided/github.enc.json` changes |
| `skills/github/` | The skill every session gets: which route to use, what to tell the user when the office isn't connected yet, and how to check and run workflows |
